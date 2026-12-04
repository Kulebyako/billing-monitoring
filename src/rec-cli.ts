/**
 * rec-cli — scriptable bridge between the panel container and the external
 * advisor agent. Reads one JSON payload from stdin, writes one JSON object to
 * stdout, keeps logs on stderr.
 *
 *   node dist/rec-cli.js push    < payload.json
 *   node dist/rec-cli.js result  < payload.json
 *   node dist/rec-cli.js status  [< payload.json]
 *
 * Works through `docker exec -i <panel> node dist/rec-cli.js …` — the bot token
 * stays inside the container; the CLI never prints it (errors are sanitized).
 *
 * push   {"signature":"disk:/var:crit","severity":"crit","title":"…",
 *          "body":"…","actions":[{"id":"apt-clean","title":"…"}],
 *          "chatId":"optional override"}
 *        → {"ok":true,"id":12,"signature":"…","severity":"crit",
 *           "chatId":"…","messageId":345,"superseded":[7],"pinned":false}
 *
 * result {"id":12,"status":"done"|"failed","text":"короткий итог"}
 *        → {"ok":true,"id":12,"status":"done","edited":true,"unchanged":false}
 *
 * status {"statuses":["open","approved"],"limit":50}
 *        → {"ok":true,"cards":[{"id","signature","severity","title","body",
 *           "actions":[…],"status","chatId","messageId","createdAt",
 *           "decidedAt","resultText"}]}
 *
 * Exit codes: 0 ok · 1 runtime error · 2 usage/invalid input · 3 card not found.
 */
import { config } from './config.js';
import { initDb } from './db.js';
import {
  listRecCardViews,
  publishRecCard,
  recordRecCardResult,
  RecCardError,
  type RecAction,
  type RecResultStatus,
} from './rec-cards.js';
import type { RecCardStatus } from './db.js';

const EXIT_OK = 0;
const EXIT_RUNTIME = 1;
const EXIT_USAGE = 2;
const EXIT_NOT_FOUND = 3;

const USAGE = [
  'usage: node dist/rec-cli.js <push|result|status> [--json]',
  '  push    send a recommendation card (JSON on stdin)',
  '  result  record executor outcome done|failed (JSON on stdin)',
  '  status  list open/approved cards as JSON (stdin optional)',
].join('\n');

function writeJson(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/** Strip the bot token from any message before it can reach stdout/stderr. */
function sanitize(message: string): string {
  const token = config.telegramBotToken;
  return token ? message.split(token).join('<bot-token>') : message;
}

/**
 * Read a piped JSON payload. `docker exec -i` keeps stdin open when the caller
 * does not pipe anything, so fall back to "no payload" after a short idle/wait
 * instead of hanging forever on a stdin that never ends.
 */
function readStdin(waitMs = 1_500, idleMs = 400): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let idleTimer: NodeJS.Timeout | null = null;
    let waitTimer: NodeJS.Timeout | null = null;
    let settled = false;

    const cleanup = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      if (waitTimer) clearTimeout(waitTimer);
      process.stdin.off('data', onData);
      process.stdin.off('end', finish);
      process.stdin.off('error', finish);
    };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      // Detach the stream: an open stdin pipe must not keep the CLI alive.
      process.stdin.pause();
      process.stdin.destroy();
      resolve(Buffer.concat(chunks).toString('utf8').trim());
    };
    const onData = (chunk: Buffer | string): void => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(finish, idleMs);
    };

    process.stdin.on('data', onData);
    process.stdin.once('end', finish);
    process.stdin.once('error', finish);
    waitTimer = setTimeout(finish, waitMs);
  });
}

function parsePayload(raw: string): Record<string, unknown> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new RecCardError(`stdin is not valid JSON: ${(e as Error).message}`, 'usage');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RecCardError('stdin JSON must be an object', 'usage');
  }
  return parsed as Record<string, unknown>;
}

function exitCodeFor(error: unknown): number {
  if (error instanceof RecCardError) {
    if (error.code === 'usage') return EXIT_USAGE;
    if (error.code === 'not_found') return EXIT_NOT_FOUND;
    return EXIT_RUNTIME;
  }
  return EXIT_RUNTIME;
}

async function cmdPush(payload: Record<string, unknown>): Promise<void> {
  const result = await publishRecCard({
    signature: typeof payload.signature === 'string' ? payload.signature : undefined,
    severity:
      typeof payload.severity === 'string' ? payload.severity : undefined,
    title: typeof payload.title === 'string' ? payload.title : undefined,
    body: typeof payload.body === 'string' ? payload.body : undefined,
    actions: (payload.actions as Array<RecAction | string> | undefined) ?? null,
    chatId:
      typeof payload.chatId === 'string' || typeof payload.chatId === 'number'
        ? payload.chatId
        : undefined,
  });
  writeJson({ ok: true, ...result });
}

async function cmdResult(payload: Record<string, unknown>): Promise<void> {
  const id = Number(payload.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new RecCardError('id must be a positive integer', 'usage');
  }
  const status = String(payload.status ?? '').trim() as RecResultStatus;
  if (status !== 'done' && status !== 'failed') {
    throw new RecCardError('status must be done or failed', 'usage');
  }
  const text = typeof payload.text === 'string' ? payload.text : undefined;
  const result = await recordRecCardResult({ id, status, text });
  writeJson({ ok: true, ...result });
}

const VALID_STATUSES = new Set<string>([
  'open',
  'approved',
  'declined',
  'done',
  'failed',
  'superseded',
]);

async function cmdStatus(payload: Record<string, unknown>): Promise<void> {
  const rawStatuses = Array.isArray(payload.statuses)
    ? payload.statuses
    : ['open', 'approved'];
  const statuses: RecCardStatus[] = [];
  for (const raw of rawStatuses) {
    const status = String(raw);
    if (!VALID_STATUSES.has(status)) {
      throw new RecCardError(`unknown status: ${status}`, 'usage');
    }
    statuses.push(status as RecCardStatus);
  }
  const limit = Number(payload.limit ?? 50);
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 500) {
    throw new RecCardError('limit must be an integer between 1 and 500', 'usage');
  }
  writeJson({ ok: true, cards: listRecCardViews(statuses, limit) });
}

async function main(): Promise<number> {
  const command = (process.argv[2] ?? '').trim();
  if (!command || command === '--help' || command === '-h') {
    process.stderr.write(`${USAGE}\n`);
    writeJson({ ok: false, error: 'usage', message: USAGE });
    return EXIT_USAGE;
  }

  initDb();
  const payload = parsePayload(await readStdin());

  switch (command) {
    case 'push':
      await cmdPush(payload);
      return EXIT_OK;
    case 'result':
      await cmdResult(payload);
      return EXIT_OK;
    case 'status':
      await cmdStatus(payload);
      return EXIT_OK;
    default:
      process.stderr.write(`${USAGE}\n`);
      writeJson({ ok: false, error: 'usage', message: `unknown command: ${command}` });
      return EXIT_USAGE;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const message = sanitize(error instanceof Error ? error.message : String(error));
    const code = exitCodeFor(error);
    process.stderr.write(`[rec-cli] ${message}\n`);
    writeJson({ ok: false, error: code === EXIT_NOT_FOUND ? 'not_found' : 'error', message });
    process.exitCode = code;
  });

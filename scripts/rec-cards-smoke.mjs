#!/usr/bin/env node
/**
 * Offline smoke test for Telegram recommendation cards.
 *
 * Boots the real `dist/index.js` on a throwaway DATA_DIR, points the Bot API at
 * a local stub via `TELEGRAM_API_BASE` (no real Telegram traffic), drives
 * `dist/rec-cli.js` over stdin/stdout and asserts:
 *   - card rendering: MarkdownV2 escaping, ≤4000 chars with «…», two buttons;
 *   - supersede: previous open card is edited and its keyboard removed;
 *   - callback loop: answerCallbackQuery, decision persistence, edit, repeats,
 *     stale ids, foreign chats;
 *   - executor API: `result` (done/failed) and `status` JSON;
 *   - pinning only for group/supergroup, best-effort on failure;
 *   - SQLite survives a restart;
 *   - existing bot command handling, /metrics and /api/monitor still work;
 *   - the bot token never appears in logs.
 *
 * Exit 0 on success, 1 on any failed check.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = '123456:REC_SMOKE_BOT_TOKEN';
const CHAT_ID = '424242';
const GROUP_ID = '777001';
const TZ = 'Europe/Moscow';

// ---------------------------------------------------------------------------
// Tiny test harness
// ---------------------------------------------------------------------------

let checks = 0;
let failures = 0;
const failedChecks = [];

function check(name, condition, detail = '') {
  checks += 1;
  if (condition) {
    console.log(`  ok   ${name}`);
    return true;
  }
  failures += 1;
  failedChecks.push(`${name}${detail ? ` — ${detail}` : ''}`);
  console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  return false;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeout = 25_000, interval = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(interval);
  }
  throw new Error(`timeout waiting for ${label}`);
}

// ---------------------------------------------------------------------------
// Stub Telegram Bot API
// ---------------------------------------------------------------------------

const calls = [];
let nextMessageId = 1000;
let updateSeq = 9000;
let updates = [];
let pinFails = true;
const chatTypes = new Map([
  [CHAT_ID, 'private'],
  [GROUP_ID, 'supergroup'],
]);

function queueUpdate(update) {
  updateSeq += 1;
  updates.push({ update_id: updateSeq, ...update });
  return updateSeq;
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

const stub = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
  if (!match) {
    sendJson(res, 404, { ok: false, description: 'not found' });
    return;
  }
  const token = match[1];
  const method = match[2];
  if (token !== TOKEN) {
    sendJson(res, 401, { ok: false, description: 'unauthorized' });
    return;
  }
  if (method === 'getUpdates') {
    const offset = Number(url.searchParams.get('offset') || 0);
    if (offset > 0) updates = updates.filter((u) => u.update_id >= offset);
    sendJson(res, 200, { ok: true, result: updates });
    return;
  }
  const body = await readBody(req);
  calls.push({ method, body, at: Date.now() });
  switch (method) {
    case 'sendMessage':
      sendJson(res, 200, {
        ok: true,
        result: {
          message_id: nextMessageId,
          chat: { id: Number(body.chat_id) },
          date: Math.floor(Date.now() / 1000),
        },
      });
      nextMessageId += 1;
      return;
    case 'editMessageText':
      sendJson(res, 200, { ok: true, result: { message_id: body.message_id } });
      return;
    case 'answerCallbackQuery':
      sendJson(res, 200, { ok: true, result: true });
      return;
    case 'getChat':
      sendJson(res, 200, {
        ok: true,
        result: {
          id: Number(body.chat_id),
          type: chatTypes.get(String(body.chat_id)) || 'private',
        },
      });
      return;
    case 'pinChatMessage':
      if (pinFails) {
        sendJson(res, 400, {
          ok: false,
          error_code: 400,
          description: 'Bad Request: not enough rights to pin a message',
        });
        return;
      }
      sendJson(res, 200, { ok: true, result: true });
      return;
    default:
      sendJson(res, 200, { ok: true, result: true });
  }
});

function countCalls(method, predicate = () => true) {
  return calls.filter((call) => call.method === method && predicate(call)).length;
}

function lastSend(chatId = CHAT_ID) {
  return calls
    .filter((call) => call.method === 'sendMessage' && String(call.body.chat_id) === String(chatId))
    .at(-1)?.body;
}

function lastEdit(messageId) {
  return calls
    .filter((call) => call.method === 'editMessageText' && call.body.message_id === messageId)
    .at(-1)?.body;
}

function answerFor(callbackId) {
  return calls.find(
    (call) => call.method === 'answerCallbackQuery' && call.body.callback_query_id === callbackId,
  )?.body;
}

const keyboardOf = (message) => message?.reply_markup?.inline_keyboard;
const keyboardCleared = (message) =>
  Array.isArray(keyboardOf(message)) && keyboardOf(message).length === 0;

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-cards-smoke-'));
const port = await freePort();

const baseEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_ENV: 'production',
  TZ,
  PORT: String(port),
  DATA_DIR: dataDir,
  DB_PATH: path.join(dataDir, 'billing.db'),
  PANEL_PASSWORD: 'smoke-panel-password',
  SESSION_SECRET: 'smoke-session-secret',
  CREDENTIALS_KEY: 'x'.repeat(40),
  TELEGRAM_BOT_TOKEN: TOKEN,
  TELEGRAM_CHAT_ID: CHAT_ID,
  TELEGRAM_API_BASE: '',
  VICTORIAMETRICS_URL: '',
  SYNC_CRON: '0 0 1 1 *',
  REMINDER_CRON: '0 0 1 1 *',
  MONITOR_SUMMARY_CRON: '0 0 1 1 *',
  PLAYWRIGHT_HEADLESS: '1',
};

await new Promise((resolve, reject) => {
  stub.once('error', reject);
  stub.listen(0, '127.0.0.1', resolve);
});
baseEnv.TELEGRAM_API_BASE = `http://127.0.0.1:${stub.address().port}`;

const apps = [];
const appLogs = [];

function startApp(env = baseEnv) {
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const state = { child, stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => {
    state.stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    state.stderr += chunk;
  });
  apps.push(state);
  appLogs.push(state);
  return state;
}

function waitExit(child, timeout = 10_000) {
  if (child.exitCode != null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeout);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function runCli(args, payload, env = baseEnv) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['dist/rec-cli.js', ...args], {
      cwd: ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('close', (code) => {
      let json = null;
      try {
        json = JSON.parse(out.trim().split('\n').filter(Boolean).at(-1) ?? '');
      } catch {
        json = null;
      }
      resolve({ code, out, err, json });
    });
    if (payload === undefined) child.stdin.end();
    else child.stdin.end(JSON.stringify(payload));
  });
}

async function waitHttp() {
  return waitFor(
    async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/login`);
        return res.status === 200;
      } catch {
        return false;
      }
    },
    { timeout: 20_000, label: 'app HTTP' },
  );
}

// ---------------------------------------------------------------------------
// Test body
// ---------------------------------------------------------------------------

async function main() {
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.js')) || !fs.existsSync(path.join(ROOT, 'dist', 'rec-cli.js'))) {
    console.error('dist/ is missing — run `npm run build` first');
    return 1;
  }

  console.log('[smoke] DATA_DIR', dataDir);
  const app1 = startApp();
  await waitHttp();

  // --- 1. Card rendering -------------------------------------------------
  console.log('\n[1] card rendering');
  const specialBody =
    'Диск /var 94%. Проверить [логи] (journal) *_~` >#+-=|{}.!\\ и apt.';
  const pushA = await runCli(['push'], {
    signature: 'disk:/var:crit',
    severity: 'crit',
    title: 'Диск почти полон на web-1',
    body: specialBody,
    actions: [
      { id: 'apt-clean', title: 'Очистить apt-кеш' },
      { id: 'journal-vacuum', title: 'vacuum журналов' },
    ],
  });
  check('push exits 0', pushA.code === 0, `code=${pushA.code} stderr=${pushA.err.trim()}`);
  check('push returns JSON ok', pushA.json?.ok === true, JSON.stringify(pushA.json));
  const idA = pushA.json?.id;
  const messageIdA = pushA.json?.messageId;
  check('push returns id + messageId', Number.isInteger(idA) && Number.isInteger(messageIdA));

  const msgA = lastSend();
  check('card sent to the configured chat', String(msgA?.chat_id) === CHAT_ID, String(msgA?.chat_id));
  check('card uses MarkdownV2', msgA?.parse_mode === 'MarkdownV2');
  check('card carries title', (msgA?.text ?? '').includes('Диск почти полон'));
  const kbA = keyboardOf(msgA);
  check(
    'inline keyboard has two buttons in one row',
    Array.isArray(kbA) && kbA.length === 1 && kbA[0].length === 2,
    JSON.stringify(kbA),
  );
  check('buttons are «✅ Делаем» / «❌ Не делаем»', kbA?.[0]?.[0]?.text === '✅ Делаем' && kbA?.[0]?.[1]?.text === '❌ Не делаем');
  check('callback_data rec:do:<id>', kbA?.[0]?.[0]?.callback_data === `rec:do:${idA}`);
  check('callback_data rec:no:<id>', kbA?.[0]?.[1]?.callback_data === `rec:no:${idA}`);
  check(
    'callback_data fits 64 bytes',
    (kbA ?? [[]]).flat().every((button) => Buffer.byteLength(button.callback_data ?? '', 'utf8') <= 64),
  );
  const textA = msgA?.text ?? '';
  check('length ≤ 4000', textA.length <= 4000, String(textA.length));
  check(
    'agent text is escaped for MarkdownV2',
    textA.includes('\\[') &&
      textA.includes('\\]') &&
      textA.includes('\\(') &&
      textA.includes('\\)') &&
      textA.includes('\\*') &&
      textA.includes('\\_') &&
      textA.includes('\\`') &&
      textA.includes('web\\-1'),
    textA.slice(0, 400),
  );
  check('action ids are shown', textA.includes('apt-clean') && textA.includes('journal-vacuum'));
  check('private chat is not pinned', countCalls('pinChatMessage') === 0);
  check('chat type was checked before pinning', countCalls('getChat') >= 1);

  // --- 2. Supersede + truncation ----------------------------------------
  console.log('\n[2] supersede and truncation');
  const longBody = 'Строка журнала: nginx upstream timeout. '.repeat(500);
  const pushB = await runCli(['push'], {
    signature: 'sig-b',
    severity: 'warn',
    title: 'Новый набор рекомендаций',
    body: longBody,
    actions: [{ id: 'journal-vacuum', title: 'vacuum журналов' }],
  });
  check('second push exits 0', pushB.code === 0, pushB.err.trim());
  const idB = pushB.json?.id;
  const messageIdB = pushB.json?.messageId;
  const msgB = lastSend();
  check('long card is truncated to ≤4000', (msgB?.text ?? '').length <= 4000, String((msgB?.text ?? '').length));
  check('truncation is marked with «…»', (msgB?.text ?? '').includes('…'));
  check('superseded list contains the old card', (pushB.json?.superseded ?? []).includes(idA));

  const supersededEdit = calls.find(
    (call) => call.method === 'editMessageText' && call.body.message_id === messageIdA,
  )?.body;
  check('old card message was edited', Boolean(supersededEdit));
  check(
    'old card says «Заменено новым набором рекомендаций»',
    (supersededEdit?.text ?? '').includes('Заменено новым набором рекомендаций'),
  );
  check('old card keyboard removed', keyboardCleared(supersededEdit));

  const statusB = await runCli(['status'], {});
  check('status exits 0', statusB.code === 0, statusB.err.trim());
  check(
    'status shows exactly one open card',
    statusB.json?.cards?.length === 1 && statusB.json.cards[0].id === idB,
    JSON.stringify(statusB.json?.cards?.map((card) => [card.id, card.status])),
  );

  // --- 3. Approve via callback ------------------------------------------
  console.log('\n[3] callback «Делаем»');
  queueUpdate({
    callback_query: {
      id: 'cb-do-b',
      data: `rec:do:${idB}`,
      from: { id: 111 },
      message: { message_id: messageIdB, chat: { id: Number(CHAT_ID), type: 'private' } },
    },
  });
  await waitFor(() => Boolean(answerFor('cb-do-b')), { label: 'answer cb-do-b' });
  check('answerCallbackQuery is called', Boolean(answerFor('cb-do-b')));
  const approvedEdit = lastEdit(messageIdB);
  check('card is edited on approval', Boolean(approvedEdit));
  check(
    'approval label «✅ Принято в работу HH:MM»',
    /✅ Принято в работу \d{2}:\d{2}/.test(approvedEdit?.text ?? ''),
    approvedEdit?.text?.slice(-120),
  );
  check('keyboard removed after decision', keyboardCleared(approvedEdit));

  const statusApproved = await runCli(['status'], {});
  check(
    'SQLite stores status=approved',
    statusApproved.json?.cards?.some((card) => card.id === idB && card.status === 'approved'),
    JSON.stringify(statusApproved.json?.cards?.map((card) => [card.id, card.status])),
  );

  // --- 4. Repeat click is a no-op ---------------------------------------
  console.log('\n[4] repeat click');
  const editsBeforeRepeat = countCalls('editMessageText');
  queueUpdate({
    callback_query: {
      id: 'cb-do-repeat',
      data: `rec:do:${idB}`,
      from: { id: 111 },
      message: { message_id: messageIdB, chat: { id: Number(CHAT_ID), type: 'private' } },
    },
  });
  await waitFor(() => Boolean(answerFor('cb-do-repeat')), { label: 'answer repeat' });
  check(
    'repeat click does not edit the card',
    countCalls('editMessageText') === editsBeforeRepeat,
    'edit count changed',
  );
  check(
    'repeat click answers with a toast',
    /Уже/.test(answerFor('cb-do-repeat')?.text ?? ''),
    answerFor('cb-do-repeat')?.text,
  );

  // --- 5. Unknown / stale id --------------------------------------------
  console.log('\n[5] stale card id');
  queueUpdate({
    callback_query: {
      id: 'cb-stale',
      data: 'rec:do:999999',
      from: { id: 111 },
      message: { message_id: 42, chat: { id: Number(CHAT_ID), type: 'private' } },
    },
  });
  await waitFor(() => Boolean(answerFor('cb-stale')), { label: 'answer stale' });
  check('stale id toast is «Устарело»', answerFor('cb-stale')?.text === 'Устарело', answerFor('cb-stale')?.text);
  check('stale id does not edit anything', !lastEdit(42));

  // --- 6. Decline -------------------------------------------------------
  console.log('\n[6] callback «Не делаем»');
  const pushC = await runCli(['push'], {
    signature: 'sig-c',
    severity: 'info',
    title: 'Информационная карточка',
    body: 'Проверить, что делать с журналами.',
    actions: [{ id: 'journal-vacuum', title: 'vacuum журналов' }],
  });
  const idC = pushC.json?.id;
  const messageIdC = pushC.json?.messageId;
  check('third push exits 0', pushC.code === 0, pushC.err.trim());
  check(
    'approved card is not superseded by a new card',
    !calls.some(
      (call) =>
        call.method === 'editMessageText' &&
        call.body.message_id === messageIdB &&
        String(call.body.text).includes('Заменено'),
    ),
  );
  queueUpdate({
    callback_query: {
      id: 'cb-no-c',
      data: `rec:no:${idC}`,
      from: { id: 111 },
      message: { message_id: messageIdC, chat: { id: Number(CHAT_ID), type: 'private' } },
    },
  });
  await waitFor(() => Boolean(answerFor('cb-no-c')), { label: 'answer cb-no-c' });
  const declinedEdit = lastEdit(messageIdC);
  check('decline label «❌ Отклонено»', (declinedEdit?.text ?? '').includes('❌ Отклонено'));
  check('decline removes keyboard', keyboardCleared(declinedEdit));
  const statusDeclined = await runCli(['status'], { statuses: ['declined'] });
  check('status accepts an explicit status filter', statusDeclined.code === 0, statusDeclined.err.trim());
  check(
    'SQLite stores status=declined',
    statusDeclined.json?.cards?.some((card) => card.id === idC && card.status === 'declined'),
  );

  // --- 7. Foreign chat cannot decide ------------------------------------
  console.log('\n[7] foreign chat');
  const pushD = await runCli(['push'], {
    signature: 'sig-d',
    severity: 'warn',
    title: 'Карточка для исполнителя',
    body: 'Очистить apt-кеш.',
    actions: [{ id: 'apt-clean', title: 'Очистить apt-кеш' }],
  });
  const idD = pushD.json?.id;
  const messageIdD = pushD.json?.messageId;
  const editsBeforeForeign = countCalls('editMessageText');
  queueUpdate({
    callback_query: {
      id: 'cb-foreign',
      data: `rec:do:${idD}`,
      from: { id: 999 },
      message: { message_id: messageIdD, chat: { id: 999, type: 'private' } },
    },
  });
  await waitFor(() => Boolean(answerFor('cb-foreign')), { label: 'answer foreign' });
  check('foreign chat gets «Нет доступа»', answerFor('cb-foreign')?.text === 'Нет доступа', answerFor('cb-foreign')?.text);
  check('foreign chat does not edit the card', countCalls('editMessageText') === editsBeforeForeign);
  const statusAfterForeign = await runCli(['status'], {});
  check(
    'card stays open after a foreign click',
    statusAfterForeign.json?.cards?.some((card) => card.id === idD && card.status === 'open'),
  );

  // --- 8. Executor result ----------------------------------------------
  console.log('\n[8] executor result');
  const resultDone = await runCli(['result'], {
    id: idD,
    status: 'done',
    text: 'apt clean выполнен',
  });
  check('result exits 0', resultDone.code === 0, resultDone.err.trim());
  check('result returns ok', resultDone.json?.ok === true, JSON.stringify(resultDone.json));
  const doneEdit = lastEdit(messageIdD);
  check('result edits the card', Boolean(doneEdit));
  check('result text is appended', (doneEdit?.text ?? '').includes('apt clean выполнен'));
  check('done label', (doneEdit?.text ?? '').includes('✅ Выполнено'));
  const statusDone = await runCli(['status'], {});
  check(
    'done card is no longer returned by status',
    !statusDone.json?.cards?.some((card) => card.id === idD),
  );

  const resultAgain = await runCli(['result'], { id: idD, status: 'done', text: 'повтор' });
  check('repeated result is idempotent', resultAgain.code === 0 && resultAgain.json?.unchanged === true);
  const statusNoInput = await runCli(['status']);
  check(
    'status works without a stdin payload',
    statusNoInput.code === 0 && statusNoInput.json?.ok === true,
    `code=${statusNoInput.code}`,
  );
  const resultMissing = await runCli(['result'], { id: 987654, status: 'failed', text: 'x' });
  check('unknown card id exits 3', resultMissing.code === 3, `code=${resultMissing.code}`);
  check('unknown card id returns not_found', resultMissing.json?.error === 'not_found');
  const badPayload = await runCli(['push'], { title: '' });
  check('invalid push payload exits 2', badPayload.code === 2, `code=${badPayload.code}`);

  // --- 9. Pinning: groups only, best-effort ------------------------------
  console.log('\n[9] pinning');
  const pinCallsBefore = countCalls('pinChatMessage');
  const pushE = await runCli(['push'], {
    signature: 'sig-group-e',
    severity: 'info',
    title: 'Групповая карточка',
    body: 'Проверка пина в группе.',
    chatId: GROUP_ID,
  });
  check('group push succeeds even when pin fails', pushE.code === 0, pushE.err.trim());
  check('group push reports pinned=false', pushE.json?.pinned === false);
  check('pin is attempted for a supergroup', countCalls('pinChatMessage') === pinCallsBefore + 1);
  check(
    'pin targets the group chat',
    calls.filter((call) => call.method === 'pinChatMessage').at(-1)?.body?.chat_id === GROUP_ID,
  );
  check('group card is delivered to the group chat', Boolean(lastSend(GROUP_ID)));

  pinFails = false;
  const pushF = await runCli(['push'], {
    signature: 'sig-group-f',
    severity: 'info',
    title: 'Ещё одна групповая карточка',
    body: 'Проверка успешного пина.',
    chatId: GROUP_ID,
  });
  check('group push reports pinned=true when allowed', pushF.json?.pinned === true);
  const groupSupersede = calls.find(
    (call) =>
      call.method === 'editMessageText' &&
      call.body.message_id === pushE.json?.messageId &&
      String(call.body.text).includes('Заменено'),
  );
  check('previous group card is superseded', Boolean(groupSupersede));

  // --- 10. Restart persistence -----------------------------------------
  console.log('\n[10] restart persistence');
  const pushG = await runCli(['push'], {
    signature: 'sig-persist',
    severity: 'warn',
    title: 'Карточка перед рестартом',
    body: 'Должна пережить рестарт.',
    actions: [{ id: 'sync-retry', title: 'Повторить синк' }],
  });
  const idG = pushG.json?.id;
  const messageIdG = pushG.json?.messageId;
  check('pre-restart push exits 0', pushG.code === 0, pushG.err.trim());

  app1.child.kill('SIGTERM');
  await waitFor(
    () => app1.child.exitCode != null || app1.child.signalCode != null,
    { timeout: 10_000, label: 'app stop' },
  );
  await sleep(300);
  check('app stopped', app1.child.exitCode != null || app1.child.signalCode != null);

  // Drop already processed updates so the restarted bot does not replay them.
  updates = [];
  const app2 = startApp();
  await waitHttp();

  const statusRestart = await runCli(['status'], {});
  check(
    'open card survives restart',
    statusRestart.json?.cards?.some(
      (card) => card.id === idG && card.status === 'open' && card.messageId === messageIdG,
    ),
    JSON.stringify(statusRestart.json?.cards?.map((card) => [card.id, card.status, card.messageId])),
  );

  queueUpdate({
    callback_query: {
      id: 'cb-after-restart',
      data: `rec:do:${idG}`,
      from: { id: 111 },
      message: { message_id: messageIdG, chat: { id: Number(CHAT_ID), type: 'private' } },
    },
  });
  await waitFor(() => Boolean(answerFor('cb-after-restart')), { label: 'answer after restart' });
  check(
    'callback still edits a card after restart',
    /Принято в работу/.test(lastEdit(messageIdG)?.text ?? ''),
  );

  // --- 11. Existing behaviour ------------------------------------------
  console.log('\n[11] existing behaviour');
  const metrics = await fetch(`http://127.0.0.1:${port}/metrics`);
  const metricsText = await metrics.text();
  check('/metrics responds 200', metrics.status === 200);
  check('/metrics still renders billing metrics', metricsText.includes('billing_services_total'));
  const monitorApi = await fetch(`http://127.0.0.1:${port}/api/monitor`);
  check('/api/monitor stays protected', monitorApi.status === 401);
  const monitorJson = await monitorApi.json().catch(() => null);
  check('/api/monitor answers JSON 401', monitorJson?.error === 'Unauthorized', JSON.stringify(monitorJson));
  const login = await fetch(`http://127.0.0.1:${port}/login`);
  check('/login responds 200', login.status === 200);

  const repliesBefore = countCalls('sendMessage');
  queueUpdate({
    message: { chat: { id: Number(CHAT_ID), type: 'private' }, text: '/list' },
  });
  await waitFor(() => countCalls('sendMessage') > repliesBefore, {
    timeout: 20_000,
    label: 'bot command reply',
  });
  check(
    'bot commands still work (/list)',
    (lastSend()?.text ?? '').includes('Услуги'),
    lastSend()?.text?.slice(0, 80),
  );

  // --- 12. No secrets in logs ------------------------------------------
  console.log('\n[12] secrets');
  const allLogs = appLogs.map((entry) => entry.stdout + entry.stderr).join('\n');
  check('bot token never appears in app logs', !allLogs.includes(TOKEN));
  check('bot token never appears in CLI output', !`${pushA.out}${pushA.err}${pushB.out}${pushB.err}`.includes(TOKEN));

  return failures === 0 ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await main();
} catch (error) {
  console.error('\n[smoke] fatal:', error instanceof Error ? error.stack : error);
  exitCode = 1;
} finally {
  for (const { child } of apps) {
    if (child.exitCode == null) {
      child.kill('SIGTERM');
      await waitExit(child, 5_000);
    }
  }
  await new Promise((resolve) => stub.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(`\n[smoke] ${checks - failures}/${checks} checks passed`);
if (failedChecks.length) {
  console.log('[smoke] failures:');
  for (const item of failedChecks) console.log(`  - ${item}`);
}
process.exitCode = exitCode;

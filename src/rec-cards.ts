import crypto from 'node:crypto';
import { config } from './config.js';
import {
  getRecCard,
  insertRecCard,
  listOpenRecCards,
  listRecCards,
  markRecCardSuperseded,
  REC_CARD_STATUSES,
  setRecCardDecision,
  setRecCardResult,
  updateRecCardMessage,
  type RecCardRow,
  type RecCardStatus,
} from './db.js';
import {
  answerCallbackQuery,
  editTelegramMessage,
  getTelegramChatType,
  pinTelegramMessage,
  sendTelegramMessage,
  setTelegramCallbackHandler,
  unpinTelegramMessage,
  type InlineKeyboardMarkup,
  type TgCallbackQuery,
} from './telegram.js';
import { b, bullet, code, escMd, i, joinBlocks } from './tg-format.js';

/**
 * Recommendation cards for Telegram.
 *
 * An external advisor agent (see `rec-cli.ts`) pushes one card per problem
 * bundle. The card carries two buttons — «✅ Делаем» / «❌ Не делаем» — and the
 * decision is stored in SQLite and reflected back into the same message.
 * Exactly one live card per chat: a new card supersedes the previous open one.
 *
 * Pins: Telegram only allows `pinChatMessage` in groups/supergroups, so in a
 * private chat we honestly do not pin (best-effort group pinning below).
 */

/** Telegram's hard limit is 4096; keep a safety margin and mark the cut. */
export const REC_CARD_MAX_LEN = 4000;

const FOOTER_TEXT = 'Действия из белого списка · решение кнопкой ниже';
const ACTIONS_HEADER = 'Что сделать';
const ACTION_DISPLAY_LIMIT = 8;
const ACTION_TITLE_MAX = 120;
const TITLE_RAW_MAX = 300;

export const REC_BUTTON_DO = '✅ Делаем';
export const REC_BUTTON_NO = '❌ Не делаем';

export type RecSeverity = 'info' | 'warn' | 'crit';

export type RecErrorCode = 'usage' | 'not_found' | 'conflict';

export class RecCardError extends Error {
  readonly code: RecErrorCode;

  constructor(message: string, code: RecErrorCode = 'conflict') {
    super(message);
    this.name = 'RecCardError';
    this.code = code;
  }
}

export type RecAction = {
  id?: string;
  title?: string;
  label?: string;
  text?: string;
  command?: string;
  manual?: boolean;
  [key: string]: unknown;
};

export type RecCardInput = {
  signature?: string;
  severity?: string;
  title?: string;
  body?: string;
  actions?: Array<RecAction | string> | null;
  /** Defaults to TELEGRAM_CHAT_ID. */
  chatId?: string | number;
};

export type PublishRecCardResult = {
  id: number;
  signature: string;
  severity: RecSeverity;
  chatId: string;
  messageId: number | null;
  /** Ids of older open cards that were replaced by this one. */
  superseded: number[];
  pinned: boolean;
};

export type RecCardView = {
  id: number;
  signature: string;
  severity: string;
  title: string;
  body: string;
  actions: RecAction[];
  status: RecCardStatus;
  chatId: string | null;
  messageId: number | null;
  createdAt: string;
  decidedAt: string | null;
  resultText: string | null;
};

// ---------------------------------------------------------------------------
// Rendering (every dynamic string goes through escMd)
// ---------------------------------------------------------------------------

export function normalizeSeverity(value: string | null | undefined): RecSeverity {
  const s = String(value ?? '').trim().toLowerCase();
  if (['crit', 'critical', 'high', 'p0', 'p1', 'fatal'].includes(s)) return 'crit';
  if (['warn', 'warning', 'medium', 'p2', 'degraded'].includes(s)) return 'warn';
  return 'info';
}

function severityBadge(severity: string): string {
  switch (normalizeSeverity(severity)) {
    case 'crit':
      return '🔴';
    case 'warn':
      return '🟡';
    default:
      return '🟢';
  }
}

export function normalizeActions(raw: unknown): RecAction[] {
  if (!Array.isArray(raw)) return [];
  const out: RecAction[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const title = item.trim();
      if (title) out.push({ title });
      continue;
    }
    if (item && typeof item === 'object') {
      const rec = item as RecAction;
      const title = String(rec.title ?? rec.label ?? rec.text ?? rec.id ?? '').trim();
      if (title) out.push({ ...rec, title });
    }
  }
  return out;
}

export function cardActions(card: RecCardRow): RecAction[] {
  try {
    return normalizeActions(JSON.parse(card.actions_json));
  } catch {
    return [];
  }
}

function actionLines(actions: RecAction[]): string[] {
  const shown = actions.slice(0, ACTION_DISPLAY_LIMIT);
  const lines = shown.map((action, idx) => {
    const rawTitle = String(action.title ?? '').trim();
    const title =
      rawTitle.length > ACTION_TITLE_MAX
        ? `${rawTitle.slice(0, ACTION_TITLE_MAX - 1)}…`
        : rawTitle;
    const label = action.id
      ? `${code(String(action.id))} — ${escMd(title)}`
      : escMd(title);
    return bullet(`${escMd(`${idx + 1}.`)} ${label}`);
  });
  if (actions.length > shown.length) {
    lines.push(bullet(escMd(`… ещё ${actions.length - shown.length}`)));
  }
  return lines;
}

/** `2026-12-04 09:31:00` (SQLite UTC) → `12:31` in the configured timezone. */
function fmtMoscowHm(sqlUtc: string | null | undefined): string {
  if (!sqlUtc) return clockHm();
  const iso = sqlUtc.includes('T') ? sqlUtc : `${sqlUtc.replace(' ', 'T')}Z`;
  const date = new Date(iso.includes('Z') || iso.includes('+') ? iso : `${iso}Z`);
  if (Number.isNaN(date.getTime())) return clockHm();
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: config.tz,
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function clockHm(): string {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: config.tz,
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date());
}

export function statusBlockFor(card: {
  status?: RecCardStatus;
  decided_at?: string | null;
  result_text?: string | null;
}): string | null {
  switch (card.status) {
    case 'approved':
      return `✅ Принято в работу ${fmtMoscowHm(card.decided_at)}`;
    case 'declined':
      return '❌ Отклонено';
    case 'done':
      return `✅ Выполнено${card.result_text ? `\n${card.result_text}` : ''}`;
    case 'failed':
      return `❌ Не выполнено${card.result_text ? `\n${card.result_text}` : ''}`;
    default:
      return null;
  }
}

function composeCardBlocks(parts: {
  header: string;
  bodyMd: string;
  actionLines: string[];
  footer: string;
  statusBlockMd: string;
}): string {
  const blocks: string[] = [parts.header];
  if (parts.bodyMd) blocks.push(parts.bodyMd);
  if (parts.actionLines.length) {
    blocks.push([i(ACTIONS_HEADER), ...parts.actionLines].join('\n'));
  }
  if (parts.footer) blocks.push(parts.footer);
  if (parts.statusBlockMd) blocks.push(parts.statusBlockMd);
  return blocks.join('\n\n');
}

/** Cut at a safe boundary (never right after an escape backslash) and mark it. */
export function truncateMarkdown(text: string, max = REC_CARD_MAX_LEN): string {
  if (text.length <= max) return text;
  let cut = Math.max(1, max - 1);
  let backslashes = 0;
  let i = cut - 1;
  while (i >= 0 && text[i] === '\\') {
    backslashes += 1;
    i -= 1;
  }
  if (backslashes % 2 === 1) cut -= 1;
  return `${text.slice(0, cut)}…`;
}

export function renderRecCardText(
  card: {
    severity: string;
    title: string;
    body: string;
    actions: RecAction[];
    status?: RecCardStatus;
    decided_at?: string | null;
    result_text?: string | null;
  },
  opts: { statusBlock?: string | null } = {},
): string {
  const max = REC_CARD_MAX_LEN;
  const titleRaw =
    String(card.title ?? '')
      .trim()
      .slice(0, TITLE_RAW_MAX) || 'Рекомендации';
  const bodyRaw = String(card.body ?? '').trim();
  const lines = actionLines(card.actions ?? []);
  const statusBlock =
    opts.statusBlock === undefined ? statusBlockFor(card) : opts.statusBlock;
  // Once the decision/result is on the card the buttons are gone, so the
  // "решение кнопкой ниже" hint is dropped as well.
  const footer = statusBlock ? '' : i(FOOTER_TEXT);
  const statusBlockMd = statusBlock ? escMd(statusBlock) : '';
  const header = `${severityBadge(card.severity)} ${b('Рекомендации')}\n${b(titleRaw)}`;
  const build = (bodyMd: string): string =>
    composeCardBlocks({ header, bodyMd, actionLines: lines, footer, statusBlockMd });

  const full = build(escMd(bodyRaw));
  if (full.length <= max) return full;

  // Trim the body with an ellipsis; keep the actions and the decision footer.
  const buildBody = (n: number): string =>
    n > 0 ? `${escMd(bodyRaw.slice(0, n))}…` : '';
  const fits = (n: number): boolean => build(buildBody(n)).length <= max;
  if (fits(0)) {
    let lo = 0;
    let hi = bodyRaw.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(mid)) lo = mid;
      else hi = mid - 1;
    }
    // Prefer cutting at a word boundary when it is close to the limit.
    let cut = lo;
    if (cut > 0 && cut < bodyRaw.length) {
      const space = bodyRaw.lastIndexOf(' ', cut);
      if (space > cut - 60) cut = space;
    }
    return build(buildBody(cut));
  }

  // Pathological input (oversized pre-escaped text): drop the action list.
  const minimal = composeCardBlocks({
    header,
    bodyMd: '',
    actionLines: [],
    footer,
    statusBlockMd,
  });
  return minimal.length <= max ? minimal : truncateMarkdown(minimal, max);
}

export function renderStoredRecCardText(card: RecCardRow): string {
  return renderRecCardText({
    severity: card.severity,
    title: card.title,
    body: card.body,
    actions: cardActions(card),
    status: card.status,
    decided_at: card.decided_at,
    result_text: card.result_text,
  });
}

export function renderSupersededText(card: RecCardRow): string {
  const title = String(card.title ?? '').trim().slice(0, 200);
  return joinBlocks([
    `♻️ ${b('Заменено новым набором рекомендаций')}`,
    title ? i(title) : '',
  ]);
}

export function recCallbackData(id: number, decision: 'do' | 'no'): string {
  const data = `rec:${decision}:${id}`;
  if (Buffer.byteLength(data, 'utf8') > 64) {
    throw new RecCardError('callback_data exceeds 64 bytes', 'usage');
  }
  return data;
}

export function recCardKeyboard(id: number): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: REC_BUTTON_DO, callback_data: recCallbackData(id, 'do') },
        { text: REC_BUTTON_NO, callback_data: recCallbackData(id, 'no') },
      ],
    ],
  };
}

export function emptyKeyboard(): InlineKeyboardMarkup {
  return { inline_keyboard: [] };
}

// ---------------------------------------------------------------------------
// Publish / supersede / pin
// ---------------------------------------------------------------------------

function deriveSignature(title: string, body: string, actions: RecAction[]): string {
  const digest = crypto
    .createHash('sha1')
    .update(`${title}\u0000${body}\u0000${actions.map((a) => a.id ?? a.title).join(',')}`)
    .digest('hex');
  return `auto:${digest.slice(0, 16)}`;
}

function isGroupChat(type: string | null): boolean {
  return type === 'group' || type === 'supergroup';
}

async function supersedeOpenCards(
  chatId: string,
  keepId: number,
  chatType: string | null,
): Promise<number[]> {
  const replaced: number[] = [];
  for (const old of listOpenRecCards(chatId)) {
    if (old.id === keepId) continue;
    if (old.message_id != null) {
      const res = await editTelegramMessage(
        chatId,
        old.message_id,
        renderSupersededText(old),
        { parseMode: 'MarkdownV2', replyMarkup: emptyKeyboard() },
      );
      if (!res.ok) {
        console.warn('[rec] supersede edit failed for card', old.id, res.description ?? '');
      }
      // A pinned stale card would contradict "one live card"; best-effort.
      if (isGroupChat(chatType)) {
        await unpinTelegramMessage(chatId, old.message_id);
      }
    }
    markRecCardSuperseded(old.id);
    replaced.push(old.id);
  }
  return replaced;
}

/**
 * Pin only in group/supergroup chats: Telegram rejects pins in private chats
 * and without admin rights. Failure is logged and never fails the publish.
 */
async function pinCardBestEffort(
  chatId: string,
  messageId: number,
  chatType: string | null,
): Promise<boolean> {
  if (!isGroupChat(chatType)) {
    console.log(
      `[rec] чат ${chatId} (${chatType ?? 'unknown'}) — карточка не закрепляется: Telegram разрешает пин только в группах`,
    );
    return false;
  }
  const ok = await pinTelegramMessage(chatId, messageId);
  if (!ok) {
    console.warn('[rec] pin failed (best-effort, карточка уже отправлена)');
  }
  return ok;
}

export async function publishRecCard(input: RecCardInput): Promise<PublishRecCardResult> {
  const title = String(input.title ?? '').trim();
  const body = String(input.body ?? '').trim();
  if (!title && !body) {
    throw new RecCardError('title or body is required', 'usage');
  }
  const severity = normalizeSeverity(input.severity);
  const actions = normalizeActions(input.actions);
  const signature = String(input.signature ?? '').trim() || deriveSignature(title, body, actions);
  const chatId = String(input.chatId ?? config.telegramChatId ?? '').trim();
  if (!chatId) {
    throw new RecCardError('TELEGRAM_CHAT_ID не задан (и chatId не передан)', 'usage');
  }

  // Insert first: the row id is the `callback_data` payload, so it must exist
  // before the message is sent.
  const id = insertRecCard({
    signature,
    severity,
    title: title || 'Рекомендации',
    body,
    actionsJson: JSON.stringify(actions),
    chatId,
  });
  const card = getRecCard(id);
  if (!card) throw new RecCardError(`card ${id} vanished after insert`, 'conflict');

  const sent = await sendTelegramMessage(renderStoredRecCardText(card), {
    parseMode: 'MarkdownV2',
    chatId,
    replyMarkup: recCardKeyboard(id),
  });
  if (!sent.ok || sent.messageId == null) {
    setRecCardResult(id, 'failed', 'Не удалось отправить карточку в Telegram');
    throw new RecCardError(
      `sendMessage failed: ${sent.description ?? 'unknown error'}`,
      'conflict',
    );
  }
  updateRecCardMessage(id, chatId, sent.messageId);

  // One getChat decides both pinning and un-pinning of superseded cards.
  const chatType = await getTelegramChatType(chatId);
  const superseded = await supersedeOpenCards(chatId, id, chatType);
  const pinned = await pinCardBestEffort(chatId, sent.messageId, chatType);

  return { id, signature, severity, chatId, messageId: sent.messageId, superseded, pinned };
}

// ---------------------------------------------------------------------------
// Callback routing (the polling loop in telegram.ts calls this)
// ---------------------------------------------------------------------------

export function parseRecCallback(
  data: string | null | undefined,
): { decision: 'do' | 'no'; id: number } | null {
  const match = /^rec:(do|no):(\d{1,18})$/.exec(String(data ?? '').trim());
  if (!match) return null;
  const id = Number(match[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return { decision: match[1] as 'do' | 'no', id };
}

function repeatedToast(status: RecCardStatus): string {
  switch (status) {
    case 'approved':
      return 'Уже принято в работу';
    case 'declined':
      return 'Уже отклонено';
    case 'done':
      return 'Уже выполнено';
    case 'failed':
      return 'Уже обработано';
    default:
      return 'Устарело';
  }
}

export async function handleRecCardCallback(query: TgCallbackQuery): Promise<void> {
  const chatId = String(query.message?.chat?.id ?? '');
  // Buttons are authorised by chat: cards from another chat are left untouched.
  if (!chatId || (config.telegramChatId && chatId !== String(config.telegramChatId))) {
    await answerCallbackQuery(query.id, 'Нет доступа');
    return;
  }
  const parsed = parseRecCallback(query.data);
  if (!parsed) {
    await answerCallbackQuery(query.id, 'Неизвестное действие');
    return;
  }

  const card = getRecCard(parsed.id);
  if (!card || (card.chat_id && String(card.chat_id) !== chatId)) {
    await answerCallbackQuery(query.id, 'Устарело');
    return;
  }
  if (card.status !== 'open') {
    await answerCallbackQuery(query.id, repeatedToast(card.status));
    return;
  }

  const target: 'approved' | 'declined' = parsed.decision === 'do' ? 'approved' : 'declined';
  if (!setRecCardDecision(card.id, target)) {
    // Lost a race (superseded between read and write).
    await answerCallbackQuery(query.id, 'Устарело');
    return;
  }
  const updated = getRecCard(card.id);
  if (updated?.message_id != null) {
    const res = await editTelegramMessage(
      chatId,
      updated.message_id,
      renderStoredRecCardText(updated),
      { parseMode: 'MarkdownV2', replyMarkup: emptyKeyboard() },
    );
    if (!res.ok) {
      console.warn('[rec] decision edit failed for card', updated.id, res.description ?? '');
    }
  }
  await answerCallbackQuery(query.id, target === 'approved' ? 'Принято' : 'Отклонено');
}

export function registerRecCardCallbacks(): void {
  setTelegramCallbackHandler(handleRecCardCallback);
}

// ---------------------------------------------------------------------------
// Executor API (used by rec-cli.ts)
// ---------------------------------------------------------------------------

export function listRecCardViews(
  statuses: RecCardStatus[] = ['open', 'approved'],
  limit = 50,
): RecCardView[] {
  const allowed = new Set<RecCardStatus>(REC_CARD_STATUSES);
  const unknown = statuses.filter((status) => !allowed.has(status));
  if (unknown.length) {
    throw new RecCardError(`unknown status: ${unknown.join(', ')}`, 'usage');
  }
  return listRecCards(statuses, limit).map((row) => ({
    id: row.id,
    signature: row.signature,
    severity: row.severity,
    title: row.title,
    body: row.body,
    actions: cardActions(row),
    status: row.status,
    chatId: row.chat_id,
    messageId: row.message_id,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    resultText: row.result_text,
  }));
}

export type RecResultStatus = 'done' | 'failed';

export async function recordRecCardResult(input: {
  id: number;
  status: RecResultStatus;
  text?: string;
}): Promise<{ id: number; status: RecCardStatus; edited: boolean; unchanged: boolean }> {
  if (!Number.isSafeInteger(input.id) || input.id <= 0) {
    throw new RecCardError('id must be a positive integer', 'usage');
  }
  if (input.status !== 'done' && input.status !== 'failed') {
    throw new RecCardError('status must be done or failed', 'usage');
  }
  const card = getRecCard(input.id);
  if (!card) throw new RecCardError(`card ${input.id} not found`, 'not_found');
  if (card.status === input.status) {
    return { id: card.id, status: card.status, edited: false, unchanged: true };
  }
  if (card.status !== 'open' && card.status !== 'approved') {
    throw new RecCardError(`card ${card.id} is ${card.status}; result not accepted`, 'conflict');
  }
  const changed = setRecCardResult(card.id, input.status, input.text?.trim() || null);
  if (!changed) {
    throw new RecCardError(`card ${card.id} changed concurrently`, 'conflict');
  }
  const updated = getRecCard(card.id);
  if (!updated) throw new RecCardError(`card ${card.id} vanished`, 'conflict');

  let edited = false;
  if (updated.message_id != null && updated.chat_id) {
    const res = await editTelegramMessage(
      updated.chat_id,
      updated.message_id,
      renderStoredRecCardText(updated),
      { parseMode: 'MarkdownV2', replyMarkup: emptyKeyboard() },
    );
    edited = res.ok;
    if (!res.ok) {
      console.warn('[rec] result edit failed for card', updated.id, res.description ?? '');
    }
  }
  return { id: updated.id, status: updated.status, edited, unchanged: false };
}

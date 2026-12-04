import { config } from './config.js';

/**
 * Thin Telegram Bot API client.
 *
 * All requests go through `callApi()`, which builds the URL from
 * `config.telegramApiBase` (overridable via `TELEGRAM_API_BASE` — the smoke
 * test points it at a local stub). The bot token is part of the URL path, so
 * composed URLs are never logged: only method names and API descriptions are.
 */

export type InlineKeyboardButton = { text: string; callback_data?: string; url?: string };

export type InlineKeyboardMarkup = { inline_keyboard: InlineKeyboardButton[][] };

export type SendTelegramOpts = {
  /** Default MarkdownV2. Pass null for plain text. */
  parseMode?: 'HTML' | 'MarkdownV2' | 'Markdown' | null;
  /** Defaults to TELEGRAM_CHAT_ID. */
  chatId?: string | number;
  /** Inline keyboard; pass a markdown with an empty `inline_keyboard` to clear it. */
  replyMarkup?: InlineKeyboardMarkup | null;
  disableNotification?: boolean;
};

export type TelegramMessageResult = {
  ok: boolean;
  messageId: number | null;
  description: string | null;
  errorCode: number | null;
};

export type EditTelegramResult = {
  ok: boolean;
  /** True when Telegram answered "message is not modified" — still a success. */
  unchanged: boolean;
  description: string | null;
};

type TgApiResponse<T> = {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
};

/** Never let the bot token leak into a log line via an error description. */
export function sanitizeTelegramError(message: string | null | undefined): string | null {
  if (!message) return null;
  const token = config.telegramBotToken;
  return token ? message.split(token).join('<bot-token>') : message;
}

function apiUrl(method: string): string {
  return `${config.telegramApiBase}/bot${config.telegramBotToken}/${method}`;
}

async function callApi<T>(
  method: string,
  payload: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<TgApiResponse<T>> {
  if (!config.telegramBotToken) {
    return { ok: false, description: 'TELEGRAM_BOT_TOKEN is not set' };
  }
  try {
    const res = await fetch(apiUrl(method), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let data: TgApiResponse<T> | null = null;
    try {
      data = (await res.json()) as TgApiResponse<T>;
    } catch {
      data = null;
    }
    if (!res.ok || data?.ok !== true) {
      return {
        ok: false,
        description: sanitizeTelegramError(data?.description) ?? `HTTP ${res.status}`,
        error_code: data?.error_code ?? res.status,
      };
    }
    return data;
  } catch (e) {
    return {
      ok: false,
      description: sanitizeTelegramError((e as Error).message) ?? 'request failed',
    };
  }
}

/**
 * Send a message and return its `message_id` (needed for card editing/pinning).
 * Prefer this over `sendTelegram()` whenever the caller must keep a handle.
 */
export async function sendTelegramMessage(
  text: string,
  opts: SendTelegramOpts = {},
): Promise<TelegramMessageResult> {
  const chatId = opts.chatId ?? config.telegramChatId;
  if (!config.telegramBotToken || !chatId) {
    console.warn('[telegram] TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set — skip send');
    return { ok: false, messageId: null, description: 'telegram not configured', errorCode: null };
  }
  const parseMode = opts.parseMode === undefined ? 'MarkdownV2' : opts.parseMode;
  const body: Record<string, unknown> = {
    chat_id: String(chatId),
    text,
    disable_web_page_preview: true,
  };
  if (parseMode) body.parse_mode = parseMode;
  if (opts.replyMarkup) body.reply_markup = opts.replyMarkup;
  if (opts.disableNotification) body.disable_notification = true;

  const res = await callApi<{ message_id: number }>('sendMessage', body);
  if (!res.ok) {
    return {
      ok: false,
      messageId: null,
      description: res.description ?? 'send failed',
      errorCode: res.error_code ?? null,
    };
  }
  return {
    ok: true,
    messageId: typeof res.result?.message_id === 'number' ? res.result.message_id : null,
    description: null,
    errorCode: null,
  };
}

/** Boolean wrapper kept for the existing callers (reminders, alerts, summary). */
export async function sendTelegram(
  text: string,
  opts: SendTelegramOpts = {},
): Promise<boolean> {
  const res = await sendTelegramMessage(text, opts);
  if (res.ok) return true;
  console.error('[telegram] send failed', res.errorCode ?? '', res.description ?? '');
  // Fallback plain text if Markdown parse fails (same behaviour as before).
  const parseMode = opts.parseMode === undefined ? 'MarkdownV2' : opts.parseMode;
  if (parseMode && res.errorCode === 400) {
    const plain = text
      .replace(/[*_`\\[\]]/g, '')
      .replace(/\\([_*\[\]()~`>#+\-=|{}.!\\])/g, '$1');
    return sendTelegram(plain, { ...opts, parseMode: null });
  }
  return false;
}

export type EditTelegramOpts = {
  parseMode?: 'HTML' | 'MarkdownV2' | 'Markdown' | null;
  /** Pass `{ inline_keyboard: [] }` to remove the buttons. */
  replyMarkup?: InlineKeyboardMarkup | null;
};

export async function editTelegramMessage(
  chatId: string | number,
  messageId: number,
  text: string,
  opts: EditTelegramOpts = {},
): Promise<EditTelegramResult> {
  const parseMode = opts.parseMode === undefined ? 'MarkdownV2' : opts.parseMode;
  const body: Record<string, unknown> = {
    chat_id: String(chatId),
    message_id: messageId,
    text,
  };
  if (parseMode) body.parse_mode = parseMode;
  if (opts.replyMarkup) body.reply_markup = opts.replyMarkup;

  const res = await callApi('editMessageText', body);
  if (res.ok) return { ok: true, unchanged: false, description: null };
  if (/message is not modified/i.test(res.description ?? '')) {
    return { ok: true, unchanged: true, description: null };
  }
  return { ok: false, unchanged: false, description: res.description ?? 'edit failed' };
}

export async function answerCallbackQuery(
  callbackQueryId: string,
  text?: string,
  showAlert = false,
): Promise<boolean> {
  const body: Record<string, unknown> = { callback_query_id: callbackQueryId };
  if (text) body.text = text;
  if (showAlert) body.show_alert = true;
  const res = await callApi('answerCallbackQuery', body);
  if (!res.ok) {
    console.warn('[telegram] answerCallbackQuery failed', res.description ?? '');
  }
  return res.ok;
}

export async function getTelegramChatType(
  chatId: string | number,
): Promise<string | null> {
  const res = await callApi<{ type?: string }>('getChat', { chat_id: String(chatId) });
  if (!res.ok) {
    console.warn('[telegram] getChat failed', res.description ?? '');
    return null;
  }
  return res.result?.type ?? null;
}

/** Best-effort pin; Telegram rejects pins in private chats and without rights. */
export async function pinTelegramMessage(
  chatId: string | number,
  messageId: number,
): Promise<boolean> {
  const res = await callApi('pinChatMessage', {
    chat_id: String(chatId),
    message_id: messageId,
    disable_notification: true,
  });
  if (!res.ok) {
    console.warn('[telegram] pinChatMessage failed', res.description ?? '');
    return false;
  }
  return true;
}

/** Best-effort unpin, used when a pinned card is superseded by a newer one. */
export async function unpinTelegramMessage(
  chatId: string | number,
  messageId: number,
): Promise<boolean> {
  const res = await callApi('unpinChatMessage', {
    chat_id: String(chatId),
    message_id: messageId,
  });
  if (!res.ok) {
    console.warn('[telegram] unpinChatMessage failed', res.description ?? '');
    return false;
  }
  return true;
}

export type TgCallbackQuery = {
  id: string;
  data?: string;
  from?: { id: number; username?: string };
  message?: {
    message_id: number;
    chat?: { id: number | string; type?: string };
    text?: string;
  };
};

export type TgCallbackHandler = (query: TgCallbackQuery) => Promise<void>;

let callbackHandler: TgCallbackHandler | null = null;

/**
 * Register the inline-keyboard handler used by the existing polling loop.
 * Kept as a setter (instead of importing callbacks here) to avoid a circular
 * import between `telegram.ts` and the feature modules that use it.
 */
export function setTelegramCallbackHandler(handler: TgCallbackHandler | null): void {
  callbackHandler = handler;
}

export type TgCommandHandler = (cmd: string, args: string) => Promise<string>;

type TgUpdate = {
  update_id: number;
  message?: {
    chat?: { id: number | string; type?: string };
    text?: string;
  };
  callback_query?: TgCallbackQuery;
};

let offset = 0;
let polling = false;

async function dispatchCallback(query: TgCallbackQuery): Promise<void> {
  if (!callbackHandler) {
    // Always stop the client-side spinner, even without a feature handler.
    await answerCallbackQuery(query.id);
    return;
  }
  try {
    await callbackHandler(query);
  } catch (e) {
    console.error('[telegram] callback handler failed', sanitizeTelegramError((e as Error).message));
    await answerCallbackQuery(query.id, 'Ошибка');
  }
}

export async function pollTelegramCommands(handler: TgCommandHandler): Promise<void> {
  if (!config.telegramBotToken || polling) return;
  polling = true;
  const url = `${config.telegramApiBase}/bot${config.telegramBotToken}/getUpdates?timeout=0&offset=${offset}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return;
    const data = (await res.json()) as { ok: boolean; result?: TgUpdate[] };
    for (const upd of data.result || []) {
      offset = upd.update_id + 1;
      try {
        if (upd.callback_query) {
          await dispatchCallback(upd.callback_query);
          continue;
        }
        const text = upd.message?.text?.trim();
        const chatId = String(upd.message?.chat?.id ?? '');
        if (!text || !text.startsWith('/')) continue;
        if (config.telegramChatId && chatId !== String(config.telegramChatId)) continue;
        const [cmdRaw, ...rest] = text.split(/\s+/);
        const cmd = cmdRaw.replace(/@\w+$/, '').toLowerCase();
        const reply = await handler(cmd, rest.join(' '));
        await sendTelegram(reply);
      } catch (e) {
        console.error(
          '[telegram] update handler failed',
          sanitizeTelegramError((e as Error).message),
        );
      }
    }
  } catch (e) {
    console.error('[telegram] poll error', sanitizeTelegramError((e as Error).message));
  } finally {
    polling = false;
  }
}

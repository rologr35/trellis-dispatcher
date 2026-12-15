import {consoleNotifier, type Notifier, type NotifyResult} from './notifier';

/**
 * A notifier that sends each alert to a Telegram chat through the bot API's `sendMessage`: plain
 * text, no parse mode, link previews off. It answers a failure as a result and never throws, and
 * the bot token, which the bot API puts in the URL, never reaches the error it answers.
 */

/** The longest text `sendMessage` takes. */
export const TELEGRAM_TEXT_LIMIT = 4096;

/** How long the description of a refusal may be in the error. */
const DESCRIPTION_LENGTH = 200;

/** The bot and the chat a Telegram notifier sends to, and the fetch it sends with. */
export interface TelegramOptions {
  token: string;
  chatId: string;
  /** Called with no `this`, so a Worker's global `fetch` passes as it is. */
  fetch: typeof fetch;
}

/**
 * The notifier of a bot and a chat.
 * @param options - The bot token, the chat id and the fetch
 * @returns The notifier; with a blank token or chat id, one that answers `telegram not configured` and sends nothing
 */
export function telegramNotifier(options: TelegramOptions): Notifier {
  const {token, chatId} = options;
  const fetchImpl = options.fetch;
  const hidden = (text: string) => (token === '' ? text : text.replaceAll(token, '***'));
  return {
    async send(message: string): Promise<NotifyResult> {
      if(token.trim() === '' || chatId.trim() === '') return {ok: false, error: 'telegram not configured'};
      try {
        // Called with no `this`: a Worker's global fetch throws "Illegal invocation" as a method.
        const response = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({chat_id: chatId, text: fitted(message), link_preview_options: {is_disabled: true}})
        });
        if(response.ok) return {ok: true};
        const description = descriptionOf(await response.text()).slice(0, DESCRIPTION_LENGTH);
        return {ok: false, error: hidden(`telegram ${response.status}${description ? ` ${description}` : ''}`)};
      } catch(err) {
        return {ok: false, error: hidden(`telegram ${String(err)}`)};
      }
    }
  };
}

/**
 * The notifier a Worker's secrets name: Telegram with `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`,
 * each read only as a string. With neither, the Worker's log (`consoleNotifier`); with one alone,
 * a Telegram notifier that answers `telegram not configured`, so every alert's row shows it.
 * @param env - The Worker's bindings and secrets
 * @param fetch - The fetch it sends with, called with no `this`
 * @returns The notifier
 */
export function telegramFromEnv(env: Readonly<Record<string, unknown>>, fetch: typeof globalThis.fetch): Notifier {
  const token = typeof env.TELEGRAM_BOT_TOKEN === 'string' ? env.TELEGRAM_BOT_TOKEN : undefined;
  const chatId = typeof env.TELEGRAM_CHAT_ID === 'string' ? env.TELEGRAM_CHAT_ID : undefined;
  if(token === undefined && chatId === undefined) return consoleNotifier;
  return telegramNotifier({token: token ?? '', chatId: chatId ?? '', fetch});
}

/**
 * A text within `TELEGRAM_TEXT_LIMIT`: one over it cut, ending with `…`, a high surrogate left at
 * the cut dropped so an emoji is never split, as `messages.waiting` cuts.
 * @param text - The text
 * @returns The text to send
 */
function fitted(text: string): string {
  if(text.length <= TELEGRAM_TEXT_LIMIT) return text;
  return `${text.slice(0, TELEGRAM_TEXT_LIMIT - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`;
}

/**
 * What a refusal says: the `description` of the bot API's JSON body, else the body as it came.
 * @param body - The body
 * @returns The description, empty for an empty body
 */
function descriptionOf(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if(typeof parsed === 'object' && parsed !== null && typeof (parsed as {description?: unknown;}).description === 'string') return (parsed as {description: string;}).description;
  } catch {
    // Not JSON: the body as it came.
  }
  return body.trim();
}

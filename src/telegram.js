'use strict';
// Sends messages through the official Telegram Bot API (api.telegram.org).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class TelegramError extends Error {
  constructor(method, status, description) {
    super(`Telegram ${method}: ${status} ${description || ''}`.trim());
    this.status = status;
    // 4xx other than 429 means the request itself is bad: retrying will not help.
    this.permanent = status >= 400 && status < 500 && status !== 429;
  }
}

function createTelegram({ token, chatIds, dryRun = false }) {
  if (dryRun && !chatIds.length) chatIds = ['dry-run'];
  async function call(method, body, attempts = 4) {
    if (dryRun) {
      // GitHub logs of a public repo are public: print only sizes there, full text locally.
      const content = body.text || body.photo || JSON.stringify(body.media || '');
      console.log(process.env.CI
        ? `[dry-run] ${method} (${content.length} chars)`
        : `\n[dry-run] ${method}\n${content.slice(0, 4000)}`);
      return { message_id: 0 };
    }
    for (let attempt = 1; ; attempt++) {
      let res;
      let data;
      try {
        res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(25000),
        });
        data = await res.json();
      } catch (e) {
        if (attempt >= attempts) throw new TelegramError(method, 0, 'network error');
        await sleep(2000 * attempt);
        continue;
      }
      if (data.ok) return data.result;
      if (attempt < attempts && (res.status === 429 || res.status >= 500)) {
        const wait = (data.parameters && data.parameters.retry_after) || 2 * attempt;
        await sleep(wait * 1000);
        continue;
      }
      throw new TelegramError(method, res.status, data.description);
    }
  }

  /**
   * Send an HTML message to every chat. Falls back to plain text if Telegram rejects the HTML.
   * buttons: rows of { text, url } or { text, callback_data }.
   */
  async function send(html, { silent = false, photos = [], buttons = null } = {}) {
    for (const chat_id of chatIds) {
      let msg;
      const base = {
        chat_id,
        disable_notification: silent,
        link_preview_options: { is_disabled: true },
        ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
      };
      try {
        msg = await call('sendMessage', { ...base, text: html, parse_mode: 'HTML' });
      } catch (e) {
        if (!e.permanent) throw e;
        const plain = html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
        msg = await call('sendMessage', { ...base, text: plain.slice(0, 4000) });
      }
      if (photos.length) await sendPhotos(chat_id, photos, msg && msg.message_id);
    }
  }

  async function sendPhotos(chat_id, photos, replyTo) {
    const reply = replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {};
    try {
      if (photos.length === 1) {
        await call('sendPhoto', { chat_id, photo: photos[0], disable_notification: true, ...reply }, 2);
      } else {
        const media = photos.slice(0, 10).map((p) => ({ type: 'photo', media: p }));
        await call('sendMediaGroup', { chat_id, media, disable_notification: true, ...reply }, 2);
      }
    } catch (e) {
      // Photos are a bonus: the text and the post link were already delivered.
      console.log(`photos not delivered (${e.status || 'error'})`);
    }
  }

  /**
   * Button presses and messages sent to the bot by the family (other chats are ignored).
   * Short polling only, so several runners can read at the same time.
   */
  async function readUpdates() {
    if (dryRun) return [];
    const updates = await call('getUpdates', { timeout: 0, allowed_updates: ['callback_query', 'message'] }, 2);
    if (updates.length) {
      // Confirm them so they are not read again.
      await call('getUpdates', { offset: updates[updates.length - 1].update_id + 1, timeout: 0, limit: 1 }, 2).catch(() => {});
    }
    const allowed = new Set(chatIds.map(String));
    const out = [];
    for (const u of updates) {
      const cb = u.callback_query;
      if (cb && cb.message && allowed.has(String(cb.message.chat.id))) out.push({ type: 'button', data: cb.data, id: cb.id });
      const m = u.message;
      if (m && allowed.has(String(m.chat.id)) && typeof m.text === 'string') out.push({ type: 'text', text: m.text });
    }
    return out;
  }

  const answerButton = (id, text) => (dryRun ? Promise.resolve() : call('answerCallbackQuery', { callback_query_id: id, text }, 1).catch(() => {}));

  return { call, send, readUpdates, answerButton };
}

module.exports = { createTelegram, TelegramError };

'use strict';
// Telegram voice calls through CallMeBot (free). Each person authorizes it once
// (https://api2.callmebot.com/txt/auth.php, or /start to @CallMeBot_txtbot), and sets
// Telegram > Privacy > Calls to "Everybody". The call reads a short Arabic message aloud.
// The service does not say whether a call was answered: calls stop when someone presses "سجلت".
// When the free service is busy it skips the call ("FLOOD"): the caller retries soon after.

const AUTH_URL = 'https://api2.callmebot.com/txt/auth.php';

/** The page's text as a person would read it (the reply is an HTML page with scripts). */
const visibleText = (html) => String(html)
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/**
 * What the reply means: ok; not authorized, or the calling account needs a first message from the
 * person (both need the person); or a passing problem such as FLOOD (retry soon).
 */
function readReply(status, body) {
  const text = String(body).replace(/Checking if line is busy\.*/gi, ''); // printed on every call
  const bot = (text.match(/Using bot:\s*(@\w+)/i) || [])[1] || null;
  const unauthorized = /not authori|authorization .* not received/i.test(text);
  const needsChat = !unauthorized && /conversation|move your account/i.test(text);
  const transient = !unauthorized && !needsChat
    && (status >= 500 || status === 429 || /flood|skipped|too many|line is busy|try again/i.test(text));
  const ok = status === 200 && !unauthorized && !needsChat && !transient && !/error|denied|blocked|invalid/i.test(text);
  return { ok, unauthorized, needsChat, transient, bot };
}

/** @returns {Promise<{ok, unauthorized, needsChat, transient, bot}[]>} one result per user */
async function placeCalls({ users, text, lang = 'ar-XA-Standard-B', log = () => {} }) {
  if (!users || !users.length) return [];
  return Promise.all(users.map(async (user) => {
    const url = `https://api.callmebot.com/start.php?user=${encodeURIComponent(user)}`
      + `&text=${encodeURIComponent(text.slice(0, 250))}&lang=${encodeURIComponent(lang)}&rpt=3&cc=missed`;
    const t0 = Date.now();
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(45000) });
      const body = visibleText(await res.text());
      const r = readReply(res.status, body);
      const what = r.ok ? 'placed' : r.unauthorized ? 'not authorized'
        : r.needsChat ? 'needs a first message to the calling account' : r.transient ? 'service busy, will retry' : 'problem';
      // GitHub logs are public: the reply contains the username, so it is printed only locally.
      log(`call ${what} (HTTP ${res.status}, ${((Date.now() - t0) / 1000).toFixed(0)}s)${!r.ok && !process.env.CI ? `: ${body.slice(-160)}` : ''}`);
      return r;
    } catch (e) {
      log(`call failed (${e.name})`);
      return { ok: false, unauthorized: false, needsChat: false, transient: true, bot: null };
    }
  }));
}

module.exports = { placeCalls, visibleText, readReply, AUTH_URL };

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

/** What the reply means: ok, not authorized (needs the person), or a passing problem (retry). */
function readReply(status, body) {
  const unauthorized = /not authori|authorization .* not received/i.test(body);
  const transient = !unauthorized && (status >= 500 || status === 429 || /flood|skipped|busy|try again|too many/i.test(body));
  const ok = status === 200 && !unauthorized && !transient && !/error|denied|blocked|invalid/i.test(body);
  return { ok, unauthorized, transient };
}

/** @returns {Promise<{ok: boolean, unauthorized: boolean, transient: boolean}[]>} one result per user */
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
      const what = r.ok ? 'placed' : r.unauthorized ? 'not authorized' : r.transient ? 'service busy, will retry' : 'problem';
      // GitHub logs are public: the reply contains the username, so it is printed only locally.
      log(`call ${what} (HTTP ${res.status}, ${((Date.now() - t0) / 1000).toFixed(0)}s)${!r.ok && !process.env.CI ? `: ${body.slice(-160)}` : ''}`);
      return r;
    } catch (e) {
      log(`call failed (${e.name})`);
      return { ok: false, unauthorized: false, transient: true };
    }
  }));
}

module.exports = { placeCalls, visibleText, readReply, AUTH_URL };

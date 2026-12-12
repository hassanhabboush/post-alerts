'use strict';
// Telegram voice calls through CallMeBot (free). Each person authorizes it once
// (https://api2.callmebot.com/txt/auth.php, or /start to @CallMeBot_txtbot), and sets
// Telegram > Privacy > Calls to "Everybody". The call reads a short Arabic message aloud.
// The service does not say whether a call was answered: calls stop when someone presses "سجلت".
// Its rules (from its own replies): at most one call to the same person per 65 seconds, attempts
// included, and "too many requests" when called too often. When busy it skips calls ("FLOOD").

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
  // "Result: Line is busy (call queued). The call has been queued. You will get the call in 10-20
  // seconds": the call is on its way, so this counts as placed.
  const queued = /call queued|has been queued|will get the call/i.test(text);
  // "Too many requests... called the API too often" (HTTP 503) and "Two calls to the same user
  // within 65 seconds is not allowed": slow down.
  const limited = !unauthorized && !needsChat && !queued
    && (status === 503 || status === 429 || /too many requests|to+ often|within \d+ seconds/i.test(text));
  // "FLOOD - Too many users making calls at this time. This call was skipped."
  const transient = !unauthorized && !needsChat && !limited && !queued
    && (status >= 500 || /flood|skipped|line is busy|try again/i.test(text));
  const ok = status === 200 && !unauthorized && !needsChat && !limited && !transient && !/error|denied|blocked|invalid/i.test(text);
  return { ok, unauthorized, needsChat, limited, transient, queued, bot };
}

/** @returns {Promise<{ok, unauthorized, needsChat, transient, bot}[]>} one result per user */
async function placeCalls({ users, text, lang = 'ar-XA-Standard-B', log = () => {} }) {
  if (!users || !users.length) return [];
  return Promise.all(users.map(async (user) => {
    const url = `https://api.callmebot.com/start.php?user=${encodeURIComponent(user)}`
      + `&text=${encodeURIComponent(text.slice(0, 250))}&lang=${encodeURIComponent(lang)}&rpt=3&cc=missed`;
    const t0 = Date.now();
    try {
      // It answers after 20-40 s (it waits for the line); a timeout here would count a placed call as failed.
      const res = await fetch(url, { signal: AbortSignal.timeout(65000) });
      const body = visibleText(await res.text());
      const r = readReply(res.status, body);
      const what = r.ok ? 'placed' : r.unauthorized ? 'not authorized'
        : r.needsChat ? 'needs a first message to the calling account' : r.limited ? 'too frequent, slowing down'
          : r.transient ? 'service busy (FLOOD)' : 'problem';
      // GitHub logs are public: the reply contains the username, so it is printed only locally.
      log(`call ${what} (HTTP ${res.status}, ${((Date.now() - t0) / 1000).toFixed(0)}s)${!r.ok && !process.env.CI ? `: ${body.slice(-160)}` : ''}`);
      return r;
    } catch (e) {
      log(`call failed (${e.name})`);
      return { ok: false, unauthorized: false, needsChat: false, limited: false, transient: true, bot: null };
    }
  }));
}

module.exports = { placeCalls, visibleText, readReply, AUTH_URL };

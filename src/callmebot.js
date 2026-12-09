'use strict';
// Telegram voice calls through CallMeBot (free). Each person authorizes it once
// (https://api2.callmebot.com/txt/auth.php, or /start to @CallMeBot_txtbot), and sets
// Telegram > Privacy > Calls to "Everybody". The call reads a short Arabic message aloud.
// The service does not say whether a call was answered: calls stop when someone presses "سجلت".

const AUTH_URL = 'https://api2.callmebot.com/txt/auth.php';

/** The page's text as a person would read it (the reply is an HTML page with scripts). */
const visibleText = (html) => String(html)
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/** @returns {Promise<{ok: boolean, unauthorized: boolean}[]>} one result per user */
async function placeCalls({ users, text, lang = 'ar-XA-Standard-B', log = () => {} }) {
  if (!users || !users.length) return [];
  return Promise.all(users.map(async (user) => {
    const url = `https://api.callmebot.com/start.php?user=${encodeURIComponent(user)}`
      + `&text=${encodeURIComponent(text.slice(0, 250))}&lang=${encodeURIComponent(lang)}&rpt=3&cc=missed`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(90000) });
      const body = visibleText(await res.text());
      const unauthorized = /not authori|authorization .* not received/i.test(body);
      const problem = !res.ok || unauthorized || /error|denied|blocked|spam|invalid/i.test(body);
      // GitHub logs are public: the reply contains the username, so it is printed only locally.
      log(`call ${problem ? `problem (HTTP ${res.status}${unauthorized ? ', not authorized' : ''})` : 'requested'}${problem && !process.env.CI ? `: ${body.slice(0, 160)}` : ''}`);
      return { ok: !problem, unauthorized };
    } catch (e) {
      log(`call failed (${e.name})`);
      return { ok: false, unauthorized: false };
    }
  }));
}

module.exports = { placeCalls, visibleText, AUTH_URL };

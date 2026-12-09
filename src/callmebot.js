'use strict';
// Telegram voice calls through CallMeBot (free; each person authorizes it once with /start to
// @CallMeBot_txtbot). The call reads a short Arabic message aloud.
// The service does not say whether a call was answered: calls stop when someone presses "سجلت".

async function placeCalls({ users, text, lang = 'ar-XA-Standard-B', log = () => {} }) {
  if (!users || !users.length) return;
  await Promise.allSettled(users.map(async (user) => {
    const url = `https://api.callmebot.com/start.php?user=${encodeURIComponent(user)}`
      + `&text=${encodeURIComponent(text.slice(0, 250))}&lang=${encodeURIComponent(lang)}&rpt=3&cc=missed`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(90000) });
      const body = (await res.text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const problem = /error|not |denied|spam|authori/i.test(body);
      // GitHub logs are public: the service's reply may contain the username, so print it only locally.
      log(`call ${res.ok && !problem ? 'requested' : `problem (HTTP ${res.status})`}${problem && !process.env.CI ? `: ${body.slice(0, 120)}` : ''}`);
    } catch (e) {
      log(`call failed (${e.name})`);
    }
  }));
}

module.exports = { placeCalls };

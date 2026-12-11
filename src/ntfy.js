'use strict';
// Loud phone alerts through ntfy (https://ntfy.sh, free and open source; the family installs the
// ntfy app and subscribes to the secret topic). Max priority = long vibration bursts and a pop-up,
// and the app can let it through Do Not Disturb. The "✅ سجلت" button on the notification posts to
// a second topic, which the alarm reads to stop everything.
// Messages carry no names or numbers: only the form link (public anyway) goes through the server.

const SERVER = 'https://ntfy.sh';

function createNtfy({ topic, server = SERVER, log = () => {} }) {
  const ackTopic = `${topic}-ok`;
  let lastPoll = 0;

  async function push({ title, message, click, actions = [] }) {
    try {
      const res = await fetch(server, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic, title, message, priority: 5, tags: ['rotating_light'],
          ...(click ? { click } : {}),
          actions: [...actions, { action: 'http', label: '✅ سجلت', url: `${server}/${ackTopic}`, method: 'POST', body: 'ok', clear: true }],
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) log(`phone alert not sent (HTTP ${res.status})`);
      return res.ok;
    } catch (e) {
      log(`phone alert not sent (${e.name})`);
      return false;
    }
  }

  /** Times (unix s) of "✅ سجلت" presses since `since`; at most one request every 10 s. */
  async function acks(since) {
    if (Date.now() - lastPoll < 10000) return [];
    lastPoll = Date.now();
    try {
      const res = await fetch(`${server}/${ackTopic}/json?poll=1&since=${Math.floor(since)}`, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) return [];
      return (await res.text()).split('\n').filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } })
        .filter((m) => m && m.event === 'message')
        .map((m) => m.time);
    } catch (_) {
      return [];
    }
  }

  return { push, acks };
}

module.exports = { createNtfy };

'use strict';
// End-to-end behaviour of one check, with fake Facebook, fake Telegram and a real file store.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../src/store');
const { runCheck } = require('../src/monitor');

const T = 1800000000; // the moment monitoring starts
const clock = { t: T };
const at = (minutes) => { clock.t = T + minutes * 60; };
// minute < 0: posted before monitoring started; minute > 0: after.
const post = (id, minute, text = `post ${id}`) => ({
  id: String(id), time: T + minute * 60, url: `https://fb.example/${id}`, author: 'A',
  text, links: [], photos: [], hasVideo: false, shared: null,
});

function setup() {
  at(0);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-')), 'state.json');
  return { db: new store.FileStore(file) };
}

/** A runner: `timeline` is what Facebook shows (newest last); limited runners see only the newest. */
function runner(name, { db, timeline, full, now = () => clock.t, failTelegram = false }) {
  const sent = [];
  const cfg = {
    runner: name, runId: `${name}-${Math.random()}`, profileUrl: 'https://fb.example/p',
    fullView: full, alerts: !full, alertAfterMin: 15, reportHour: 99, maxScrolls: 25,
  };
  const tg = {
    send: async (text) => {
      if (failTelegram) throw Object.assign(new Error('network'), { status: 0 });
      sent.push(text);
    },
  };
  const fb = {
    fetchNewest: async () => ({ posts: timeline().slice(-1), reason: null, ms: 1 }),
    fetchTimeline: async ({ enough }) => {
      const map = new Map();
      let reached = false;
      for (const p of [...timeline()].reverse()) { // newest first, like scrolling
        map.set(p.id, p);
        if (enough(map)) { reached = true; break; }
      }
      return full
        ? { posts: [...map.values()], reached, scrolls: 1, reason: null, ms: 1 }
        : { posts: timeline().slice(-1), reached: false, scrolls: 0, reason: null, ms: 1 };
    },
  };
  const local = { data: {}, get(k) { return this.data[k]; }, set(k, v) { this.data[k] = v; } };
  return { run: () => runCheck({ cfg, db, tg, fb, local, now }), sent };
}

const newPosts = (sent) => sent.filter((m) => /^(🆕|🔴) <b>منشور جديد/.test(m));

test('first run remembers existing posts and sends only the welcome + one example', async () => {
  const { db } = setup();
  const tl = [post(1, -60), post(2, -30)];
  const pc = runner('pc', { db, timeline: () => tl, full: true });
  await pc.run();
  assert.equal(pc.sent.length, 2);
  assert.match(pc.sent[0], /تم تشغيل المراقبة/);
  at(2);
  await pc.run();
  assert.equal(pc.sent.length, 2, 'nothing new on the second run');
});

test('a burst of posts is fully delivered by the PC: the newest at once, then the rest oldest first', async () => {
  const { db } = setup();
  const tl = [post(1, -90), post(2, -80), post(3, -70)];
  const pc = runner('pc', { db, timeline: () => tl, full: true });
  await pc.run();
  tl.push(post(4, 1, 'A'), post(5, 2, 'B'), post(6, 3, 'C'));
  at(4);
  await pc.run();
  const got = newPosts(pc.sent);
  assert.equal(got.length, 3);
  assert.ok(got[0].includes('\nC\n'), 'the newest is sent before the slow full view');
  assert.ok(got[1].includes('\nA\n') && got[2].includes('\nB\n'));
});

test('a post missed by GitHub (limited view) is caught by the PC later; nothing is sent twice', async () => {
  const { db } = setup();
  const tl = [post(1, -90), post(2, -80), post(3, -70)];
  const gh = runner('github', { db, timeline: () => tl, full: false });
  const pc = runner('pc', { db, timeline: () => tl, full: true });
  await pc.run(); // start
  tl.push(post(4, 1, 'first'), post(5, 2, 'second')); // PC is off; GitHub sees only the newest
  at(3);
  await gh.run();
  assert.equal(newPosts(gh.sent).length, 1);
  assert.ok(newPosts(gh.sent)[0].includes('second'));
  at(10);
  await pc.run(); // PC comes back
  const pcNew = newPosts(pc.sent);
  assert.equal(pcNew.length, 1, 'PC sends only the missed one');
  assert.ok(pcNew[0].includes('first'));
  at(15);
  await gh.run();
  await pc.run();
  assert.equal(newPosts(gh.sent).length + newPosts(pc.sent).length, 2, 'no duplicates later');
});

test('two runners checking at the same moment send a new post exactly once', async () => {
  for (let i = 0; i < 20; i++) {
    const { db } = setup();
    const tl = [post(1, -90), post(2, -80)];
    const a = runner('pc', { db, timeline: () => tl, full: true });
    const b = runner('github', { db, timeline: () => tl, full: false });
    await a.run();
    tl.push(post(3, 1));
    at(2);
    await Promise.all([a.run(), b.run()]);
    assert.equal(newPosts(a.sent).length + newPosts(b.sent).length, 1, `round ${i}`);
  }
});

test('if Telegram fails, the post is released and delivered by the next run', async () => {
  const { db } = setup();
  const tl = [post(1, -90), post(2, -80)];
  const ok = runner('pc', { db, timeline: () => tl, full: true });
  await ok.run();
  tl.push(post(3, 1, 'important'));
  at(2);
  const broken = runner('pc', { db, timeline: () => tl, full: true, failTelegram: true });
  const r = await broken.run();
  assert.equal(r.telegramFailed, true);
  const again = runner('github', { db, timeline: () => tl, full: false });
  at(5);
  await again.run();
  assert.equal(newPosts(again.sent).length, 1);
  assert.ok(newPosts(again.sent)[0].includes('important'));
});

test('an edit to a recent post is reported once', async () => {
  const { db } = setup();
  const tl = [post(1, -90), post(2, -20, 'رابط بعد قليل')];
  const gh = runner('github', { db, timeline: () => tl, full: false });
  const pc = runner('pc', { db, timeline: () => tl, full: true });
  await pc.run();
  tl[1] = { ...tl[1], text: 'رابط بعد قليل https://forms.gle/x' };
  at(2);
  await Promise.all([gh.run(), pc.run()]);
  const edits = [...gh.sent, ...pc.sent].filter((m) => m.includes('تعديل على منشور'));
  assert.equal(edits.length, 1);
  assert.ok(edits[0].includes('forms.gle/x'));
});

test('GitHub warns once after 15 minutes of failures, and reports the recovery', async () => {
  const { db } = setup();
  const tl = [post(1, -90)];
  let now = T;
  const pc = runner('pc', { db, timeline: () => tl, full: true });
  await pc.run();
  let broken = true;
  const gh = runner('github', { db, timeline: () => (broken ? [] : tl), full: false, now: () => now });
  await gh.run(); now += 5 * 60;
  await gh.run(); now += 5 * 60;
  await gh.run();
  assert.equal(gh.sent.length, 0, 'no alert before 15 minutes');
  now += 5 * 60;
  await gh.run();
  await gh.run();
  assert.equal(gh.sent.filter((m) => m.includes('متوقفة')).length, 1, 'exactly one alert');
  broken = false;
  now += 5 * 60;
  await gh.run();
  assert.equal(gh.sent.filter((m) => m.includes('رجعت المراقبة')).length, 1);
});

test('compare-and-swap: a stale write is rejected and retried on fresh data', async () => {
  const { db } = setup();
  const first = await db.load();
  await store.update(db, (s) => { s.gapAlertAt = 1; return true; });
  first.state.gapAlertAt = 2;
  await assert.rejects(db.save(first.state, first.version), store.ConflictError);
  const { state } = await store.update(db, (s) => { s.lastReportDate = 'x'; return true; });
  assert.equal(state.gapAlertAt, 1);
  assert.equal(state.lastReportDate, 'x');
});

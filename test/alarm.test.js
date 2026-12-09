'use strict';
// Registration links: reading and answering forms, and the card / call / stop flow.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../src/store');
const forms = require('../src/forms');
const alarm = require('../src/alarm');
const { loadFamily, nameParts } = require('../src/family');
const { runCheck } = require('../src/monitor');

const FAMILY = loadFamily({
  husband: { name: 'محمود سالم أحمد ناصر', id: '900000001', dob: '07/08/1977' },
  wife: { name: 'سعاد عبد الرحمن ناصر', id: '900000002', dob: '07/10/1980' },
  areas: ['غزة', 'دير البلح', 'خانيونس'],
  receivedBefore: 'لا',
});

// ---------- forms ----------

function formHtml(items, { title = 'تسجيل مساعدات' } = {}) {
  const data = [null, [null, items, null, null, null, null, null, null, title], null, title];
  return `<html><script>var FB_PUBLIC_LOAD_DATA_ = ${JSON.stringify(data)};</script></html>`;
}
const q = (id, title, type, { options = [], required = true } = {}) => [id, title, null, type, [[id * 10, options.map((o) => [o]), required ? 1 : 0]]];

const SAMPLE = formHtml([
  q(1, 'الاسم الرباعي للزوج', 0),
  q(2, 'رقم هوية الزوج', 0),
  q(3, 'تاريخ ميلاد الزوج', 9),
  q(4, 'اسم الزوجة رباعي', 0),
  q(5, 'رقم هوية الزوجة', 0),
  q(6, 'هل استلمت مساعدة سابقاً؟', 2, { options: ['نعم', 'لا'] }),
  q(7, 'المحافظة', 3, { options: ['شمال غزة', 'غزة', 'الوسطى', 'خانيونس', 'رفح'] }),
  q(8, 'رقم الجوال (واتساب)', 0),
  q(9, 'ملاحظات', 1, { required: false }),
  [99, 'قسم جديد', null, 8, null],
]);

test('compound names stay together', () => {
  assert.deepEqual(nameParts('سعاد عبد الرحمن ناصر'), ['سعاد', 'عبد الرحمن', 'ناصر']);
  assert.deepEqual(nameParts('محمد نور الدين علي'), ['محمد', 'نور الدين', 'علي']);
});

test('a form is read and every known question answered truthfully', () => {
  const form = forms.parseFormHtml(SAMPLE);
  assert.equal(form.closed, false);
  assert.equal(form.fields.length, 9, 'section breaks are skipped');
  const r = forms.answerForm(form, FAMILY, Date.UTC(2026, 11, 9));
  const a = Object.fromEntries(r.answers.map((x) => [x.entryId, x.value]));
  assert.equal(a['10'], 'محمود سالم أحمد ناصر');
  assert.equal(a['20'], '900000001');
  assert.equal(a['30'], '1977-08-07', 'date questions get YYYY-MM-DD');
  assert.equal(a['40'], 'سعاد عبد الرحمن ناصر');
  assert.equal(a['50'], '900000002');
  assert.equal(a['60'], 'لا');
  assert.equal(a['70'], 'غزة', 'غزة, never شمال غزة');
  assert.match(r.areaNote, /الوسطى/);
  assert.deepEqual(r.missing.map((m) => m.title), ['رقم الجوال (واتساب)', 'ملاحظات']);
  assert.ok(r.notes.some((n) => /الزوجة/.test(n)), 'three-part name in a four-part question is flagged');
  assert.ok(!r.notes.some((n) => /الزوج /.test(n)), 'the husband name is complete');

  const url = forms.prefillUrl({ ...form, base: 'https://docs.google.com/forms/d/e/X' }, r.answers);
  assert.match(url, /^https:\/\/docs\.google\.com\/forms\/d\/e\/X\/viewform\?usp=pp_url&entry\.10=/);
  assert.ok(url.includes(`entry.70=${encodeURIComponent('غزة')}`));
});

test('area: the first of the family areas that the form offers', () => {
  assert.deepEqual(forms.chooseArea(['شمال غزة', 'الوسطى', 'رفح'], FAMILY.areas).map((x) => x.option), ['الوسطى']);
  assert.deepEqual(forms.chooseArea(['محافظة خان يونس', 'رفح'], FAMILY.areas).map((x) => x.option), ['محافظة خان يونس']);
  assert.deepEqual(forms.chooseArea(['شمال غزة', 'رفح'], FAMILY.areas), []);
});

test('closed forms are recognised', () => {
  assert.deepEqual(forms.parseFormHtml('<html><div class="closedform">This form is no longer accepting responses</div></html>'), { closed: true });
});

test('links: found in posts, same key however they are written, private in the state', () => {
  const p = { text: 'سجل هنا forms.gle/AbC123. وهنا https://docs.google.com/forms/d/e/1FAIp_x/viewform?usp=sf_link' };
  const links = forms.findFormLinks(p);
  assert.deepEqual(links, ['https://forms.gle/AbC123', 'https://docs.google.com/forms/d/e/1FAIp_x/viewform?usp=sf_link']);
  assert.equal(alarm.formKey('s', 'forms.gle/AbC123'), alarm.formKey('s', 'https://forms.gle/AbC123'));
  assert.equal(alarm.formKey('s', 'https://docs.google.com/forms/d/e/1FAIp_x/viewform'), alarm.formKey('s', links[1]));
  const sealed = alarm.seal('secret', links[0]);
  assert.ok(!sealed.includes('AbC123'));
  assert.equal(alarm.unseal('secret', sealed), links[0]);
  assert.equal(alarm.unseal('other', sealed), null);
});

test('stop words', () => {
  for (const t of ['سجلت', 'سجّلت الحمدلله', '✅', 'تم', 'وقف', 'stop']) assert.ok(alarm.isStopText(t), t);
  for (const t of ['شو صار', 'تمر', 'وين الرابط']) assert.ok(!alarm.isStopText(t), t);
});

// ---------- the flow ----------

const T = 1800000000;
const clock = { t: T };
const at = (minutes) => { clock.t = T + minutes * 60; };
const post = (id, minute, text = `post ${id}`) => ({
  id: String(id), time: T + minute * 60, url: `https://fb.example/${id}`, author: 'A',
  text, links: [], photos: [], hasVideo: false, shared: null,
});
const LINK_POST = 'تسجيل مساعدات للعائلات\nhttps://forms.gle/AbC123';

function setup() {
  at(0);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-alarm-')), 'state.json');
  return new store.FileStore(file);
}

function runner(name, { db, timeline, full = true, form = null, authorized = true }) {
  const sent = [];
  const calls = [];
  const inbox = [];
  const cfg = {
    runner: name, runId: `${name}-${Math.random()}`, profileUrl: 'https://fb.example/p',
    fullView: full, alerts: !full, alertAfterMin: 15, reportHour: 99, maxScrolls: 25,
    formsSecret: 'bot-token', family: FAMILY, callUsers: ['@someone'],
    prefill: !!form, googleProfile: form ? 'x' : null, channel: 'msedge',
  };
  const tg = {
    send: async (text, opts = {}) => { sent.push({ text, buttons: opts.buttons || null }); },
    readUpdates: async () => inbox.splice(0),
    answerButton: async () => {},
  };
  const fb = {
    fetchNewest: async () => ({ posts: timeline().slice(-1), reason: null, ms: 1 }),
    fetchTimeline: async () => ({ posts: full ? timeline() : timeline().slice(-1), reached: true, scrolls: 1, reason: null, ms: 1 }),
  };
  const api = {
    placeCalls: async ({ users }) => {
      calls.push({ at: clock.t, users });
      return users.map(() => ({ ok: authorized, unauthorized: !authorized }));
    },
    dispatch: async () => true,
    resolveForm: async () => ({ id: 'X', base: 'https://docs.google.com/forms/d/e/X', viewUrl: 'https://docs.google.com/forms/d/e/X/viewform' }),
    readForm: async () => form(),
  };
  const local = { data: {}, get(k) { return this.data[k]; }, set(k, v) { this.data[k] = v; } };
  const now = () => clock.t;
  const ctx = { cfg, db, tg, api, now, log: () => {} };
  return {
    sent, calls, inbox, ctx,
    run: async () => { await runCheck({ cfg, db, tg, fb, local, now }); await alarm.tick(ctx); },
    tick: () => alarm.tick(ctx),
  };
}

const cards = (sent) => sent.filter((m) => /رابط تسجيل جديد/.test(m.text));
const reminders = (sent) => sent.filter((m) => /تذكير/.test(m.text));
const formKeyOf = (b) => b.buttons.flat().find((x) => x.callback_data).callback_data.slice(4);

test('a new link: one card, a call right away, then one every ~2 minutes until ✅', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  const pc = runner('pc', { db, timeline: () => tl });
  const gh = runner('github', { db, timeline: () => tl, full: false });
  await pc.run(); // first run: remembers what is there

  at(5);
  tl.push(post(2, 4, LINK_POST));
  await pc.run();
  await gh.run();
  const all = [...pc.sent, ...gh.sent];
  assert.equal(cards(all).length, 1, 'exactly one card');
  const card = cards(all)[0];
  assert.match(card.text, /900000001/);
  assert.match(card.text, /سعاد عبد الرحمن ناصر/);
  assert.equal(card.buttons[0][0].url, 'https://forms.gle/AbC123');
  assert.equal([...pc.calls, ...gh.calls].length, 1, 'one call, not one per runner');

  const raw = fs.readFileSync(db.file, 'utf8');
  assert.ok(!raw.includes('AbC123') && !raw.includes('9000000'), 'no link or ID number in the public state');

  at(6); // 60 s later: too soon
  await Promise.all([pc.tick(), gh.tick()]);
  assert.equal([...pc.calls, ...gh.calls].length, 1);

  at(7); // two runners at the same moment: still one call
  await Promise.all([pc.tick(), gh.tick()]);
  assert.equal([...pc.calls, ...gh.calls].length, 2);
  assert.equal(reminders([...pc.sent, ...gh.sent]).length, 1);

  at(8);
  gh.inbox.push({ type: 'button', data: `ack:${formKeyOf(card)}`, id: 'q1' });
  await gh.tick();
  assert.ok(gh.sent.some((m) => /وقفت الاتصالات/.test(m.text)));
  for (const m of [10, 12, 30, 60]) { at(m); await Promise.all([pc.tick(), gh.tick()]); }
  assert.equal([...pc.calls, ...gh.calls].length, 2, 'no calls after ✅');
});

test('replying "سجلت" stops the calls too; nobody answering stops after the window', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  const pc = runner('pc', { db, timeline: () => tl });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST)); await pc.run();
  at(7); pc.inbox.push({ type: 'text', text: 'سجلت' }); await pc.tick();
  at(9); await pc.tick();
  assert.equal(pc.calls.length, 1);

  // A second link nobody confirms.
  at(20); tl.push(post(3, 19, 'رابط تاني forms.gle/Other9')); await pc.run();
  for (let m = 22; m <= 70; m += 2) { at(m); await pc.tick(); }
  assert.ok(pc.calls.length - 1 <= alarm.MAX_CALLS);
  assert.equal(pc.sent.filter((m) => /وقفت الاتصالات بعد/.test(m.text)).length, 1, 'one closing message');
  const n = pc.calls.length;
  at(90); await pc.tick();
  assert.equal(pc.calls.length, n);
});

test('links that were already there when the feature started never ring', async () => {
  const db = setup();
  const tl = [post(1, -600, LINK_POST)];
  const pc = runner('pc', { db, timeline: () => tl });
  await pc.run();
  at(2); await pc.run();
  at(4); await pc.run();
  assert.equal(cards(pc.sent).length, 0);
  assert.equal(pc.calls.length, 0);
});

test('a link added to a post later (edit) rings', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  const pc = runner('pc', { db, timeline: () => tl });
  await pc.run();
  at(2); await pc.run(); // feature starts here
  at(30); tl[0] = post(1, -60, `post 1 ${LINK_POST}`); await pc.run();
  assert.equal(cards(pc.sent).length, 1);
  assert.equal(pc.calls.length, 1);
});

test('PC: the form is read once and a pre-filled link is sent', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  let reads = 0;
  const pc = runner('pc', { db, timeline: () => tl, form: () => { reads++; return { status: 'ok', form: { ...forms.parseFormHtml(SAMPLE), base: 'https://docs.google.com/forms/d/e/X' } }; } });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST)); await pc.run();
  const pre = pc.sent.filter((m) => /الفورم معبّى/.test(m.text));
  assert.equal(pre.length, 1);
  assert.match(pre[0].buttons[0][0].url, /usp=pp_url&entry\.10=/);
  assert.match(pre[0].text, /رقم الجوال/, 'unanswered required questions are listed');
  at(7); await pc.run();
  assert.equal(pc.sent.filter((m) => /الفورم معبّى/.test(m.text)).length, 1, 'not sent twice');
  assert.equal(reads, 1, 'not read again before the re-check time');
});

test('PC: a closed form stops the calls; a missing Google sign-in warns once', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  let status = 'login_required';
  const pc = runner('pc', { db, timeline: () => tl, form: () => ({ status }) });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST)); await pc.run();
  assert.equal(pc.sent.filter((m) => /جلسة جوجل/.test(m.text)).length, 1);
  at(16); status = 'closed'; await pc.run();
  assert.equal(pc.sent.filter((m) => /الفورم انسكّر/.test(m.text)).length, 1);
  const n = pc.calls.length;
  at(20); await pc.run();
  assert.equal(pc.calls.length, n, 'no calls after the form closed');
});

test('calls that cannot ring (CallMeBot not authorized) are reported once per link', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  const pc = runner('pc', { db, timeline: () => tl, authorized: false });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST)); await pc.run();
  for (const m of [7, 9, 11]) { at(m); await pc.tick(); }
  assert.equal(pc.calls.length, 4, 'it keeps trying: authorizing later makes the next call ring');
  assert.equal(pc.sent.filter((m) => /CallMeBot مش مفعّل/.test(m.text)).length, 1);
});

test('CallMeBot replies are read as text, not as their scripts', () => {
  const { visibleText } = require('../src/callmebot');
  const page = '<html><script>gtag("config"); var error = null;</script><p>Checking Authorization for @x... Authorization for user @x is not received. Warning! User not authorized.</p></html>';
  assert.equal(visibleText(page), 'Checking Authorization for @x... Authorization for user @x is not received. Warning! User not authorized.');
  assert.equal(visibleText('<script>if (error) {}</script><p>Call queued</p>'), 'Call queued');
});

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
const { loadFamily, loadFamilies, nameParts } = require('../src/family');
const { runCheck } = require('../src/monitor');

// Fictional people: the repo is public.
const FAMILY_RAW = {
  husband: { name: 'محمود سالم أحمد ناصر', id: '900000001', dob: '07/08/1977' },
  wife: { name: 'سعاد عبد الرحمن ناصر', id: '900000002', dob: '07/10/1980' },
  areas: ['غزة', 'دير البلح', 'خانيونس'],
  receivedBefore: 'لا',
};
const FAMILY = loadFamily(FAMILY_RAW);
const FAMILY2_RAW = {
  husband: { name: 'خالد عمر يوسف سالم', id: '900000003', dob: '09/01/1998' },
  wife: { name: 'ليلى محمود سالم ناصر', id: '900000004', dob: '01/10/2004' },
  areas: ['غزة'], familySize: 4, phone: '0590000001',
};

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


test('family size as a choice, and the wife phone question is left to the family', () => {
  assert.equal(forms.chooseCount(['1-3', '4-6', '7-9', '10 فأكثر'], 7), '7-9');
  assert.equal(forms.chooseCount(['5', '6', '7', '8 فأكثر'], 7), '7');
  assert.equal(forms.chooseCount(['أقل من 5', 'من 5 إلى 8', 'أكثر من 8'], 7), 'من 5 إلى 8');
  assert.equal(forms.chooseCount(['+6', '1-5'], 7), '+6');
  assert.equal(forms.chooseCount(['كبير', 'صغير'], 7), null);

  const fam = loadFamily({ ...FAMILY_RAW, phone: '0590000000', familySize: 7 });
  const form = forms.parseFormHtml(formHtml([
    q(1, 'رقم الجوال', 0),
    q(2, 'رقم جوال الزوجة', 0),
    q(3, 'عدد أفراد الأسرة', 2, { options: ['1-3', '4-6', '7-9'] }),
  ]));
  const r = forms.answerForm(form, fam);
  assert.deepEqual(r.answers.map((a) => a.value), ['0590000000', '7-9']);
  assert.deepEqual(r.missing.map((m) => m.title), ['رقم جوال الزوجة']);
});

test('several families: one object or a list; each answers the form with its own data', () => {
  assert.equal(loadFamilies(JSON.stringify(FAMILY_RAW)).length, 1, 'the old single-family format still works');
  const fams = loadFamilies(JSON.stringify([FAMILY_RAW, FAMILY2_RAW]));
  assert.equal(fams.length, 2);
  assert.deepEqual(fams.map((f) => f.label), ['عائلة محمود', 'عائلة خالد']);
  assert.equal(fams[1].maritalStatus, 'متزوج', 'husband and wife: married');
  assert.equal(loadFamilies('[{"areas":[]}]').length, 0, 'an entry without people is ignored');
  const { idValid } = require('../src/family');
  assert.ok(idValid('123456782') && !idValid('123456789') && !idValid('12345678'), 'ID check digit');

  const form = forms.parseFormHtml(formHtml([
    q(1, 'اسم رب الأسرة رباعي', 0),
    q(2, 'رقم الهوية', 0),
    q(3, 'الحالة الاجتماعية', 2, { options: ['أعزب/عزباء', 'متزوج/ة', 'أرمل/ة', 'مطلق/ة'] }),
    q(4, 'عدد أفراد الأسرة', 0),
    q(5, 'المحافظة', 2, { options: ['شمال غزة', 'غزة', 'الوسطى'] }),
    q(6, 'رقم الجوال', 0),
  ]));
  const a = fams.map((f) => forms.answerForm(form, f).answers.map((x) => x.value));
  assert.deepEqual(a[1], ['خالد عمر يوسف سالم', '900000003', 'متزوج/ة', '4', 'غزة', '0590000001']);
  assert.equal(a[0][1], '900000001');
});

test('CallMeBot replies (real texts): busy is retried, things only the family can fix are reported', () => {
  const { visibleText, readReply } = require('../src/callmebot');
  const page = '<html><script>gtag("config"); var error = null;</script><p>Checking Authorization for @x... Authorization for user @x is not received. Warning! User not authorized.</p></html>';
  assert.equal(visibleText(page), 'Checking Authorization for @x... Authorization for user @x is not received. Warning! User not authorized.');
  const pick = (r) => ({ ok: r.ok, unauthorized: r.unauthorized, needsChat: r.needsChat, transient: r.transient });
  assert.deepEqual(pick(readReply(200, visibleText(page))), { ok: false, unauthorized: true, needsChat: false, transient: false });
  // Its rules, from its own replies during the test of 2026-12-11:
  assert.ok(readReply(503, 'Oops! Too many requests... You have called to the API to often. Please review your script/code/app.').limited);
  assert.ok(readReply(200, 'ERROR: Two calls to the same user (@x) within 65 seconds is not allowed. This is to prevent the bot to overload the resources and colapse.').limited);
  const flood = 'Checking Authorization for @x... Using bot: @CallMeBot_API8 Autorization OK User:@x Text to speech:نص Converting mp3 file. Starting Telegram Audio Call. Checking if line is busy... Script started! Script ended before Timeout. Error: FLOOD - Too many users making calls at this time. This call was skipped. If the issue persist, please contact support@callmebot.com End.-';
  assert.deepEqual(pick(readReply(200, flood)), { ok: false, unauthorized: false, needsChat: false, transient: true });
  const chat = 'Using bot: @CallMeBot_API8 Autorization OK User:@x Starting Telegram Audio Call. Checking if line is busy... Error: please send a message to @CallMeBot_API8 to start a conversation. Then, it will be able to call you normally using the API If the problem persist, please contact @callmebot_com to move your account manually. End.-';
  assert.deepEqual(pick(readReply(200, chat)), { ok: false, unauthorized: false, needsChat: true, transient: false });
  assert.equal(readReply(200, chat).bot, '@CallMeBot_API8');
  const rang = 'Using bot: @CallMeBot_API8 Autorization OK User:@x Starting Telegram Audio Call. Checking if line is busy... Script started! Call answered. End.-';
  assert.deepEqual(pick(readReply(200, rang)), { ok: true, unauthorized: false, needsChat: false, transient: false }, '"Checking if line is busy" is printed on every call');
  // The usual reply when it works (2026-12-12): the call is queued and rings 10-20 seconds later.
  const queued = 'Checking Authorization for @x... Using bot: @CallMeBot_API8 Autorization OK User:@x Text to speech:نص Converting mp3 file. Starting Telegram Audio Call. Checking if line is busy... Result: Line is busy (call queued). The call has been queued. You will get the call in 10-20 seconds aprox. (id:1) End.-';
  assert.deepEqual(pick(readReply(200, queued)), { ok: true, unauthorized: false, needsChat: false, transient: false }, 'a queued call is on its way');
});

// ---------- the flow ----------

const T = 1800000000;
const clock = { t: T };
const at = (minutes, seconds = 0) => { clock.t = T + minutes * 60 + seconds; };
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

function runner(name, { db, timeline, full = true, form = null, callResult = () => ({ ok: true }), chrome = false, phone = false, sound = false, callDelay = null, families = null }) {
  const tabs = [];
  const sent = [];
  const pushes = [];
  const phoneAcks = [];
  const sounds = [];
  const calls = [];
  const inbox = [];
  const opened = [];
  const events = [];
  const cfg = {
    runner: name, runId: `${name}-${Math.random()}`, profileUrl: 'https://fb.example/p',
    fullView: full, alerts: !full, alertAfterMin: 15, reportHour: 99, maxScrolls: 25,
    formsSecret: 'bot-token', family: FAMILY, ...(families ? { families } : {}), callUsers: ['@someone'],
    prefill: !!form, googleProfile: form ? 'x' : null, formsChannel: 'chrome',
  };
  const tg = {
    send: async (text, opts = {}) => { events.push('send'); sent.push({ text, buttons: opts.buttons || null }); },
    readUpdates: async () => inbox.splice(0),
    answerButton: async () => {},
  };
  const fb = {
    fetchNewest: async () => ({ posts: timeline().slice(-1), reason: null, ms: 1 }),
    fetchTimeline: async () => {
      events.push('full');
      return { posts: full ? timeline() : timeline().slice(-1), reached: true, scrolls: 1, reason: null, ms: 1 };
    },
  };
  const api = {
    placeCalls: async ({ users }) => {
      calls.push({ at: clock.t, users });
      if (callDelay) await callDelay(); // CallMeBot answers after 20-30 s
      return users.map(() => ({ ok: false, unauthorized: false, transient: false, ...callResult(calls.length) }));
    },
    dispatch: async () => true,
    resolveForm: async () => ({ id: 'X', base: 'https://docs.google.com/forms/d/e/X', viewUrl: 'https://docs.google.com/forms/d/e/X/viewform' }),
    readForm: async () => form(),
    openUrl: chrome ? (url, profile = null) => { opened.push(url); tabs.push({ url, profile }); } : null,
    phoneAlert: phone ? async (m) => { pushes.push({ at: clock.t, ...m }); return true; } : null,
    phoneAcks: phone ? async (since) => phoneAcks.filter((x) => x >= since) : null,
    alarmSound: sound ? () => sounds.push(clock.t) : null,
  };
  const local = { data: {}, get(k) { return this.data[k]; }, set(k, v) { this.data[k] = v; } };
  const now = () => clock.t;
  const ctx = { cfg, db, tg, api, now, log: () => {} };
  return {
    sent, calls, inbox, opened, tabs, events, ctx, pushes, phoneAcks, sounds,
    run: async () => { await runCheck({ cfg, db, tg, fb, local, now, alarmCtx: ctx }); await alarm.tick(ctx); },
    tick: () => alarm.tick(ctx),
  };
}

const cards = (sent) => sent.filter((m) => /رابط تسجيل جديد/.test(m.text));
const reminders = (sent) => sent.filter((m) => /رابط التسجيل نزل من/.test(m.text));
const formKeyOf = (b) => b.buttons.flat().find((x) => x.callback_data).callback_data.slice(4);

test('a new post goes out before the slow full view', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  const pc = runner('pc', { db, timeline: () => tl });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST));
  pc.events.length = 0;
  await pc.run();
  assert.equal(pc.events[0], 'send', 'the post is sent first');
  assert.ok(pc.events.indexOf('full') > pc.events.indexOf('send'));
  assert.equal(pc.calls.length, 1, 'and the first call is placed before the full view too');
});

test('a new link: one card, a call right away, then one per 70 s (CallMeBot rule) until ✅', async () => {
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

  at(6); // 60 s: CallMeBot refuses two calls within 65 s
  await Promise.all([pc.tick(), gh.tick()]);
  assert.equal([...pc.calls, ...gh.calls].length, 1);
  assert.equal(reminders([...pc.sent, ...gh.sent]).length, 1, 'reminders every 30 s meanwhile');

  at(6, 10); // two runners at the same moment: still one call
  await Promise.all([pc.tick(), gh.tick()]);
  assert.equal([...pc.calls, ...gh.calls].length, 2);

  at(6, 20);
  gh.inbox.push({ type: 'button', data: `ack:${formKeyOf(card)}`, id: 'q1' });
  await gh.tick();
  assert.ok(gh.sent.some((m) => /وقفت الاتصالات/.test(m.text)));
  for (const m of [8, 9, 30, 60]) { at(m); await Promise.all([pc.tick(), gh.tick()]); }
  assert.equal([...pc.calls, ...gh.calls].length, 2, 'no calls after ✅');
});

test('CallMeBot says "too many requests": the next call waits 150 s instead of 70', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  const pc = runner('pc', { db, timeline: () => tl, callResult: (n) => (n === 1 ? { limited: true } : { ok: true }) });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST)); await pc.run();
  assert.equal(pc.calls.length, 1);
  for (const s of [70, 140]) { at(5, s); await pc.tick(); }
  assert.equal(pc.calls.length, 1, 'slowed down');
  at(5, 150); await pc.tick();
  assert.equal(pc.calls.length, 2);
  at(5, 200); await pc.tick();
  assert.equal(pc.calls.length, 2, 'that one rang: back to the 70 s gap');
  at(5, 220); await pc.tick();
  assert.equal(pc.calls.length, 3);
});

test('phone alert (ntfy): with the card, then every 30 s, no personal data, its ✅ stops everything', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  const pc = runner('pc', { db, timeline: () => tl, phone: true, sound: true });
  await pc.run();
  pc.phoneAcks.push(T + 60); // a press from an older alert must not stop the new link
  at(5); tl.push(post(2, 4, LINK_POST)); await pc.run();
  assert.equal(pc.pushes.length, 1, 'right away');
  assert.equal(pc.pushes[0].click, 'https://forms.gle/AbC123');
  assert.ok(!JSON.stringify(pc.pushes).match(/9000000|ناصر|سعاد/), 'no names or ID numbers go to the phone alert server');
  assert.equal(pc.sounds.length, 1, 'PC alarm sound');
  at(5, 30); await pc.tick();
  assert.equal(pc.pushes.length, 2);
  pc.phoneAcks.push(T + 5 * 60 + 40);
  at(5, 45); await pc.tick();
  assert.ok(pc.sent.some((m) => /وقفت الاتصالات/.test(m.text)));
  const n = { pushes: pc.pushes.length, calls: pc.calls.length, sounds: pc.sounds.length };
  for (const s of [80, 120, 300]) { at(5, s); await pc.tick(); }
  assert.deepEqual({ pushes: pc.pushes.length, calls: pc.calls.length, sounds: pc.sounds.length }, n, 'all quiet after ✅');
});

test('a call waiting for CallMeBot (20-30 s) does not hold up ✅, phone alerts or the next pass', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  let answer;
  const pending = new Promise((r) => { answer = r; });
  const pc = runner('pc', { db, timeline: () => tl, phone: true, callDelay: () => pending });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST));
  let t = Date.now();
  await pc.run();
  assert.ok(Date.now() - t < 9000, 'the check goes on while the call is being placed');
  assert.equal(pc.calls.length, 1);
  assert.equal(pc.pushes.length, 1);
  at(5, 30);
  t = Date.now();
  await pc.tick();
  assert.ok(Date.now() - t < 5000, 'a pass stays short');
  assert.equal(pc.pushes.length, 2, 'phone alert on time although the call has not been answered yet');
  assert.equal(pc.calls.length, 1, 'no second call while the first is still being placed');
  pc.phoneAcks.push(T + 5 * 60 + 35);
  at(5, 40); await pc.tick();
  assert.ok(pc.sent.some((m) => /وقفت الاتصالات/.test(m.text)), '✅ is read at once');
  answer();
  await alarm.settle(pc.ctx);
  const { state } = await db.load();
  assert.ok(Object.values(state.forms)[0].rang, 'the late answer is still recorded');
});

test('replying "سجلت" stops the calls too; nobody answering stops after 10 minutes', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  const pc = runner('pc', { db, timeline: () => tl });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST)); await pc.run();
  at(5, 20); pc.inbox.push({ type: 'text', text: 'سجلت' }); await pc.tick();
  at(7); await pc.tick();
  assert.equal(pc.calls.length, 1);

  // A second link nobody confirms.
  const before = pc.calls.length;
  at(20); tl.push(post(3, 19, 'رابط تاني forms.gle/Other9')); await pc.run();
  for (let s = 5; s <= 20 * 60; s += 5) { at(20, s); await pc.tick(); }
  const made = pc.calls.length - before;
  assert.ok(made >= 8 && made <= 10, `about one call every 70 s for 10 minutes (${made})`);
  assert.equal(pc.sent.filter((m) => /وقفت الاتصالات بعد/.test(m.text)).length, 1, 'one closing message');
  const n = pc.calls.length;
  at(60); await pc.tick();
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

test('PC: a pre-filled link is sent and opened in Chrome once; the form is re-checked every minute', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  let reads = 0;
  const pc = runner('pc', {
    db, timeline: () => tl, chrome: true,
    form: () => { reads++; return { status: 'ok', form: { ...forms.parseFormHtml(SAMPLE), base: 'https://docs.google.com/forms/d/e/X' } }; },
  });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST)); await pc.run();
  const pre = pc.sent.filter((m) => /الفورم معبّى/.test(m.text));
  assert.equal(pre.length, 1);
  assert.match(pre[0].buttons[0][0].url, /usp=pp_url&entry\.10=/);
  assert.match(pre[0].text, /رقم الجوال/, 'unanswered required questions are listed');
  assert.equal(pc.opened.length, 1);
  assert.match(pc.opened[0], /^https:\/\/docs\.google\.com\/forms\/d\/e\/X\/viewform\?usp=pp_url/);
  at(5, 30); await pc.tick();
  assert.equal(reads, 1, 'not read again within the minute');
  at(6, 10); await pc.tick();
  assert.equal(reads, 2, 're-checked: is it still open?');
  assert.equal(pc.sent.filter((m) => /الفورم معبّى/.test(m.text)).length, 1, 'not sent twice');
  assert.equal(pc.opened.length, 1, 'not opened twice');
});

test('two families: both in the card, a pre-filled form and a Chrome tab for each', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  const pc = runner('pc', {
    db, timeline: () => tl, chrome: true,
    families: [FAMILY, loadFamily({ ...FAMILY2_RAW, chromeProfile: 'Profile 2' })],
    form: () => ({ status: 'ok', form: { ...forms.parseFormHtml(SAMPLE), base: 'https://docs.google.com/forms/d/e/X' } }),
  });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST)); await pc.run();
  const card = cards(pc.sent)[0];
  assert.match(card.text, /عائلة محمود[\s\S]*900000001[\s\S]*عائلة خالد[\s\S]*900000003/);
  const pre = pc.sent.filter((m) => /الفورم معبّى/.test(m.text));
  assert.equal(pre.length, 2, 'one pre-filled form per family');
  assert.match(pre[0].text, /عائلة محمود/);
  assert.match(pre[1].text, /عائلة خالد/);
  assert.ok(pre[0].buttons[0][0].url.includes('entry.20=900000001'));
  assert.ok(pre[1].buttons[0][0].url.includes('entry.20=900000003'));
  assert.deepEqual(pc.tabs.map((o) => o.profile), [null, 'Profile 2'], 'two tabs, each in its family\'s profile');
  assert.ok(pc.tabs[1].url.includes('entry.20=900000003'));
});

test('two families without a pre-filled form: the plain link opens once per family', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  const pc = runner('pc', { db, timeline: () => tl, chrome: true, families: [FAMILY, loadFamily(FAMILY2_RAW)], form: () => ({ status: 'error' }) });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST)); await pc.run();
  assert.deepEqual(pc.opened, ['https://forms.gle/AbC123', 'https://forms.gle/AbC123']);
});

test('PC: without a Google sign-in the plain link opens in Chrome; a closed form stops the calls', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  let status = 'login_required';
  const pc = runner('pc', { db, timeline: () => tl, form: () => ({ status }), chrome: true });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST)); await pc.run();
  assert.equal(pc.sent.filter((m) => /مش مسجّل دخول/.test(m.text)).length, 1);
  assert.deepEqual(pc.opened, ['https://forms.gle/AbC123']);
  at(5, 50); await pc.tick();
  assert.equal(pc.opened.length, 1);
  assert.equal(pc.sent.filter((m) => /مش مسجّل دخول/.test(m.text)).length, 1, 'warned once');

  // With the sign-in done, the closed form is noticed and the calls stop.
  status = 'closed';
  at(16); await pc.tick();
  assert.equal(pc.sent.filter((m) => /الفورم انسكّر/.test(m.text)).length, 1);
  const n = pc.calls.length;
  at(16, 50); await pc.tick();
  assert.equal(pc.calls.length, n, 'no calls after the form closed');
});

test('only form links are ever opened in Chrome', () => {
  assert.ok(alarm.safeFormUrl('https://docs.google.com/forms/d/e/X/viewform?usp=pp_url&entry.1=a'));
  assert.ok(alarm.safeFormUrl('https://forms.gle/AbC123'));
  for (const u of ['--headless', 'http://forms.gle/x', 'https://evil.example/forms.gle/', 'file:///C:/x', 'javascript:alert(1)']) assert.ok(!alarm.safeFormUrl(u), u);
});

test('calls that cannot ring (CallMeBot not authorized) are reported once per link', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  const pc = runner('pc', { db, timeline: () => tl, callResult: () => ({ unauthorized: true }) });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST)); await pc.run();
  for (const s of [70, 140, 210]) { at(5, s); await pc.tick(); }
  assert.equal(pc.calls.length, 4, 'it keeps trying: authorizing later makes the next call ring');
  assert.equal(pc.sent.filter((m) => /CallMeBot مش مفعّل/.test(m.text)).length, 1);
});

test('silent phone: the family is told why, once per link (busy service after 3 tries, or a first message needed)', async () => {
  const db = setup();
  const tl = [post(1, -60)];
  const pc = runner('pc', { db, timeline: () => tl, callResult: () => ({ transient: true }) });
  await pc.run();
  at(5); tl.push(post(2, 4, LINK_POST)); await pc.run();
  for (let s = 10; s <= 150; s += 10) { at(5, s); await pc.tick(); }
  assert.equal(pc.calls.length, 3, 'busy (FLOOD): tried again every 70 s');
  assert.equal(pc.sent.filter((m) => /مزحومة/.test(m.text)).length, 1);

  const db2 = setup();
  const tl2 = [post(1, -60)];
  const pc2 = runner('pc', { db: db2, timeline: () => tl2, callResult: () => ({ needsChat: true, bot: '@CallMeBot_API8' }) });
  await pc2.run();
  at(5); tl2.push(post(2, 4, LINK_POST)); await pc2.run();
  for (const s of [70, 140]) { at(5, s); await pc2.tick(); }
  const told = pc2.sent.filter((m) => /رسالة وحدة/.test(m.text));
  assert.equal(told.length, 1);
  assert.match(told[0].text, /@CallMeBot_API8/);
});

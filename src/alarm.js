'use strict';
// Registration links (Google Forms). Registration often closes within minutes, so everything here
// is built for speed. The moment a post with a link appears:
//   1. a card: the link + the family's data (tap to copy) + a "✅ سجلت" button;
//   2. right away and until someone presses ✅ (Telegram, the phone alert, or writes "سجلت"), the
//      form closes, or 10 minutes pass: a loud phone alert (ntfy) and a Telegram reminder every
//      30 s, a call (CallMeBot) as often as the service allows (one per 70 s), and on the PC an
//      alarm sound;
//   3. on the PC: the form is read with the bot's signed-in Chrome profile, a pre-filled link is
//      sent, and the link opens by itself in the family's own Chrome.
// Nothing is ever submitted: the family reviews the form and presses Submit themselves.
//
// Every runner (PC, GitHub check, GitHub alarm loop) works through the shared state with
// compare-and-swap, so a card is sent once and two runners never call at the same time.
// The repo is public: the link is stored encrypted, the key is derived from the bot token.

const crypto = require('crypto');
const store = require('./store');
const msg = require('./messages');
const forms = require('./forms');

const CLAIM_TTL = 10 * 60;
const CALL_GAP = 70;              // CallMeBot: "Two calls to the same user within 65 seconds is not allowed"
const LIMIT_GAP = 150;            // CallMeBot said "too many requests": slow down
const REMIND_GAP = 30;            // Telegram reminder + loud phone alert (ntfy)
const SOUND_MS = 12000;           // PC alarm sound
const WINDOW = 10 * 60;           // calls stop 10 minutes after the link appeared
const MAX_CALLS = 30;             // attempts, a safety limit
const LINK_AGE = 3 * 86400;       // links in posts up to 3 days old are watched (edits add links)
const PREFILL_AGE = 6 * 3600;     // a pre-filled link is still useful hours later
const PREFILL_TRIES = 3;
const RECHECK = 60;               // PC, while calling: is the form still open?
const LOGIN_RETRY = 10 * 60;      // PC: try again after a Google sign-in
const LOGIN_WARN_EVERY = 6 * 3600;
const STALLED = 3 * 60;           // no call for this long: start the GitHub loop again
const POLL_MS = 5000;             // how often button presses are read while calling
const LOOP_MS = 13 * 60 * 1000;   // GitHub alarm job: a little longer than the window

const CALL_TEXT = 'انتبه! نزل رابط تسجيل مساعدات جديد. افتح التيليجرام وسجل الآن.';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- the link stays private in the public repo ----------

const keyOf = (secret) => crypto.createHash('sha256').update(`post-alerts/forms/${secret}`).digest();

const formKey = (secret, url) => crypto.createHmac('sha256', keyOf(secret)).update(forms.canonicalForm(url)).digest('hex').slice(0, 16);

function seal(secret, text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyOf(secret), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}

function unseal(secret, blob) {
  try {
    const b = Buffer.from(String(blob), 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', keyOf(secret), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch (_) {
    return null;
  }
}

// ---------- state helpers ----------
// forms[key] = { t: found at, u: sealed link, q?: 1 (old link, no alarm),
//   cc?/by?: card claim, card?: card sent at, calls?: attempts, ack?: stopped at, ackBy?,
//   end?: timed out at, pf?: 'ok'|'login'|'closed'|'error' (pre-fill), pft?: tries,
//   chk?: last form read, op?: opened on the PC }
// alarm = { last: last call, retry?: 1 (last call was skipped), rem: last reminder,
//   disp: GitHub loop started, login: sign-in warning sent }

const isActive = (f, now) => !f.q && !f.ack && !f.end && !!f.card && now - f.t < WINDOW && (f.calls || 0) < MAX_CALLS;
const activeKeys = (s, now) => Object.keys(s.forms || {}).filter((k) => isActive(s.forms[k], now));
const ackRow = (fk) => [{ text: '✅ سجلت', callback_data: `ack:${fk}` }];
const linkRow = (text, url) => [{ text, url }];
const safeFormUrl = (u) => /^https:\/\/(docs\.google\.com\/forms\/|forms\.gle\/)/i.test(String(u || ''));
/** Every family to register (each gets its own pre-filled form and Chrome tab). */
const familiesOf = (cfg) => (cfg.families && cfg.families.length ? cfg.families : cfg.family ? [cfg.family] : []);

function firstLine(text) {
  return String(text || '').split('\n').map((l) => l.trim()).find((l) => l && !/https?:\/\/|forms\.gle/i.test(l)) || '';
}

// ---------- 1. new links -> card ----------

/** Registers registration links found in announced posts and sends their card (once, by one runner). */
async function handlePosts({ cfg, db, tg, posts, edited = new Set(), now, log }) {
  if (!cfg.formsSecret) return { cards: 0 };
  const t0 = now();
  const found = new Map();
  for (const p of posts) {
    if (!p.time || t0 - p.time > LINK_AGE) continue;
    for (const url of forms.findFormLinks(p)) {
      const fk = formKey(cfg.formsSecret, url);
      if (!found.has(fk)) found.set(fk, { url, post: p });
    }
  }

  const claimed = [];
  const { state } = await store.update(db, (s) => {
    claimed.length = 0;
    let changed = false;
    if (!s.formsSince) { s.formsSince = t0; changed = true; }
    for (const [fk, { url, post }] of found) {
      if (s.forms[fk]) continue;
      const e = s.posts[store.key(post.id)];
      if (!e || !(e.s || e.q)) continue; // the post itself is announced first
      const fresh = post.time >= s.formsSince - 600 || edited.has(post.id);
      s.forms[fk] = fresh ? { t: t0, u: seal(cfg.formsSecret, url) } : { t: t0, q: 1 };
      changed = true;
    }
    for (const [fk, f] of Object.entries(s.forms)) {
      if (f.q || f.card || f.ack || f.end || !f.u || t0 - f.t >= WINDOW) continue;
      const mine = f.by === cfg.runId;
      if (!mine && f.cc && t0 - f.cc <= CLAIM_TTL) continue; // another runner is sending it
      if (!mine) { f.cc = t0; f.by = cfg.runId; changed = true; }
      claimed.push(fk);
    }
    return changed;
  });
  if (!claimed.length) return { cards: 0 };

  const sent = new Set();
  const broken = new Set();
  for (const fk of claimed) {
    const url = unseal(cfg.formsSecret, state.forms[fk].u);
    if (!url) { broken.add(fk); continue; }
    const hit = found.get(fk);
    try {
      await tg.send(msg.formCard(url, hit ? firstLine(hit.post.text) : '', familiesOf(cfg)), {
        buttons: [linkRow('📝 افتح رابط التسجيل', url), ackRow(fk)],
      });
      sent.add(fk);
    } catch (e) {
      log(`card not sent: ${e.message}`);
      break;
    }
  }
  const at = now();
  await store.update(db, (s) => {
    let changed = false;
    for (const fk of claimed) {
      const f = s.forms[fk];
      if (!f || f.by !== cfg.runId) continue;
      if (sent.has(fk)) f.card = at;
      else if (broken.has(fk)) f.q = 1; // cannot be read back (the bot token changed)
      else f.cc = 0;                    // free for the next run
      delete f.by;
      if (f.card || f.q) delete f.cc;
      changed = true;
    }
    if (sent.size) s.alarm.rem = at; // the card is the first notification
    return changed;
  });
  if (sent.size) log(`registration link: ${sent.size} card(s) sent`);
  return { cards: sent.size };
}

// ---------- 2. "✅ سجلت" ----------

function isStopText(text) {
  if (/^\s*(✅|☑|✔)/.test(text)) return true;
  return /^(سجلت|سجلنا|سجلتها|سجلناها|تم|تمام|خلص|خلصت|خلصنا|وقف|اوقف|بكفي|كفي|stop|done|ok)(\s|$)/.test(forms.norm(text));
}

/** Reads ✅ presses (Telegram and the phone alert) and replies; stops the alarm for those forms. */
async function processUpdates({ db, tg, now, log, api = {}, state = null }) {
  let updates = [];
  try { updates = await tg.readUpdates(); } catch (e) { log(`updates not read: ${e.message}`); }
  // "✅ سجلت" on the phone alert: only presses made after a link appeared count for it.
  let phoneAcks = [];
  if (api.phoneAcks) {
    const live = Object.values((state || (await db.load()).state).forms || {}).filter((f) => !f.q && !f.ack && !f.end);
    if (live.length) phoneAcks = await api.phoneAcks(Math.min(...live.map((f) => f.t)));
  }
  if (!updates.length && !phoneAcks.length) return 0;
  const t0 = now();
  const keys = new Set();
  const presses = [];
  let all = false;
  for (const u of updates) {
    if (u.type === 'button' && /^ack:[0-9a-f]+$/.test(u.data || '')) { keys.add(u.data.slice(4)); presses.push(u.id); }
    else if (u.type === 'text' && isStopText(u.text)) all = true;
  }
  if (!keys.size && !all && !phoneAcks.length) return 0;
  let stopped = 0;
  await store.update(db, (s) => {
    stopped = 0;
    for (const [fk, f] of Object.entries(s.forms)) {
      if (f.q || f.ack) continue;
      const open = !f.end && t0 - f.t < WINDOW;
      const byPhone = open && phoneAcks.some((at) => at >= f.t);
      if (keys.has(fk) || (all && open) || byPhone) { f.ack = t0; f.ackBy = byPhone ? 'phone' : 'family'; stopped++; }
    }
    return stopped > 0;
  });
  await Promise.all(presses.map((id) => tg.answerButton(id, '✅ تمام')));
  if (stopped) {
    log(`alarm stopped by the family (${stopped})`);
    await tg.send(msg.alarmStopped()).catch((e) => log(`stop message not sent: ${e.message}`));
  }
  return stopped;
}

// ---------- 3. calls ----------

/** Telegram reminder and loud phone alert every 30 s. The state decides who sends, so none doubles. */
async function maybeRemind({ cfg, db, tg, now, api, log }) {
  const t0 = now();
  let due = null;
  await store.update(db, (s) => {
    due = null;
    const keys = activeKeys(s, t0);
    if (!keys.length) return false;
    const a = s.alarm;
    const remind = t0 - (a.rem || 0) >= REMIND_GAP;
    const push = !!api.phoneAlert && t0 - (a.push || 0) >= REMIND_GAP; // the first one goes out with the card
    if (!remind && !push) return false;
    const newest = keys.sort((x, y) => s.forms[y].t - s.forms[x].t)[0];
    due = { fk: newest, remind, push, since: t0 - s.forms[newest].t, u: s.forms[newest].u };
    if (remind) a.rem = t0;
    if (push) a.push = t0;
    return true;
  });
  if (!due) return;
  const url = due.push ? unseal(cfg.formsSecret, due.u) : null;
  await Promise.all([
    due.remind ? tg.send(msg.reminder(due.since / 60), { buttons: [ackRow(due.fk)] }).catch((e) => log(`reminder not sent: ${e.message}`)) : null,
    due.push ? api.phoneAlert({
      title: '🚨 رابط تسجيل مساعدات!',
      message: `نزل من ${msg.duration(due.since / 60)}. سجّل بسرعة، الرابط بيسكّر خلال دقايق. لما تخلص اضغط ✅ سجلت.`,
      click: safeFormUrl(url) ? url : undefined,
      actions: safeFormUrl(url) ? [{ action: 'view', label: '📝 افتح الفورم', url }] : [],
    }) : null,
  ]);
}

/** Places the next call when due. The state decides who calls, so calls never overlap. */
async function maybeCall({ cfg, db, tg, now, api, log }) {
  const t0 = now();
  let due = null;
  const { state } = await store.update(db, (s) => {
    due = null;
    const keys = activeKeys(s, t0);
    if (!keys.length) return false;
    const a = s.alarm;
    if (!(cfg.callUsers.length > 0 && t0 >= (a.next || (a.last || 0) + CALL_GAP))) return false;
    const newest = keys.sort((x, y) => s.forms[y].t - s.forms[x].t)[0];
    a.last = t0;
    a.next = t0 + CALL_GAP;
    for (const k of keys) s.forms[k].calls = (s.forms[k].calls || 0) + 1;
    due = { fk: newest, n: s.forms[newest].calls };
    return true;
  });
  if (!due) return { called: false, state };

  // CallMeBot answers after 20-30 s (it waits for the line); the caller does not wait for it.
  const results = await api.placeCalls({ users: cfg.callUsers, text: CALL_TEXT, log });
  if (results && results.length) {
    const rang = results.some((r) => r.ok);
    const limited = !rang && results.some((r) => r.limited);
    const skipped = !rang && (limited || results.some((r) => r.transient));
    // Why the phone is silent, told once per link: something only the family can fix, or the
    // free service stayed busy for three attempts in a row.
    const cause = rang ? null : results.find((r) => r.needsChat) || results.find((r) => r.unauthorized)
      || (skipped && due.n >= 3 ? { busy: true } : null);
    let warn = false;
    await store.update(db, (s) => {
      const f = s.forms[due.fk];
      warn = false;
      let changed = false;
      // The service asked to slow down: the next attempt waits longer.
      if (limited && s.alarm.last === t0) { s.alarm.next = t0 + LIMIT_GAP; changed = true; }
      if (f && rang && !f.rang) { f.rang = t0; changed = true; }
      if (f && cause && !f.rang && !f.cw) { f.cw = t0; warn = true; changed = true; }
      return changed;
    });
    if (warn) {
      const text = cause.needsChat ? msg.callsNeedChat(cause.bot) : cause.unauthorized ? msg.callsNotAuthorized() : msg.callsBusy();
      await tg.send(text).catch(() => {});
    }
  }
  return { called: true, state };
}

/** Links nobody confirmed within the window: one last message, then silence. */
async function finishExpired({ cfg, db, tg, now, log }) {
  const t0 = now();
  const done = [];
  await store.update(db, (s) => {
    done.length = 0;
    for (const f of Object.values(s.forms)) {
      if (f.q || f.ack || f.end || !f.card) continue;
      if (t0 - f.t >= WINDOW || (f.calls || 0) >= MAX_CALLS) { f.end = t0; done.push({ u: f.u, t: f.t }); }
    }
    return done.length > 0;
  });
  for (const d of done) {
    log('alarm: window over');
    await tg.send(msg.alarmTimeout(unseal(cfg.formsSecret, d.u) || '', (t0 - d.t) / 60)).catch(() => {});
  }
}

/** Starts the GitHub alarm loop (alarm.yml), which keeps calling even if this PC loses power. */
async function maybeDispatch({ db, now, api, log }) {
  if (!api.dispatch) return;
  const t0 = now();
  let go = false;
  await store.update(db, (s) => {
    go = false;
    if (!activeKeys(s, t0).length) return false;
    const stalled = t0 - (s.alarm.last || 0) > STALLED;
    if (t0 - (s.alarm.disp || 0) < (stalled ? STALLED : WINDOW)) return false;
    s.alarm.disp = t0;
    go = true;
    return true;
  });
  if (go) log(`alarm loop ${(await api.dispatch()) ? 'started' : 'could not be started'}`);
}

// ---------- 4. pre-filled link and Chrome (PC) ----------

function openOnPc(api, url, log, profile = null) {
  if (!api.openUrl || !safeFormUrl(url)) return;
  try { api.openUrl(url, profile); log('form opened in Chrome'); } catch (e) { log(`could not open Chrome: ${e.message}`); }
}

async function prefill({ cfg, db, tg, now, api, log }) {
  if (!cfg.prefill) return;
  const t0 = now();
  const { state } = await db.load();
  for (const [fk, f] of Object.entries(state.forms)) {
    if (f.q || f.ack || !f.card || !f.u) continue;
    const retry = f.pf === 'login' && t0 - (f.chk || 0) >= LOGIN_RETRY;
    const fill = (!f.pf || retry) && t0 - f.t < PREFILL_AGE && (f.pft || 0) < PREFILL_TRIES;
    const check = f.pf === 'ok' && isActive(f, t0) && t0 - (f.chk || 0) >= RECHECK;
    if (!fill && !check) continue;

    const url = unseal(cfg.formsSecret, f.u);
    const resolved = url && await api.resolveForm(url).catch(() => null);
    const r = resolved ? await api.readForm(resolved, { profileDir: cfg.googleProfile, channel: cfg.formsChannel }) : { status: 'error' };
    log(`form: ${r.status}`);
    const at = now();

    if (r.status === 'closed') {
      let mine = false;
      await store.update(db, (s) => {
        const x = s.forms[fk];
        mine = false;
        if (!x || x.ack) return false;
        x.ack = at; x.ackBy = 'closed'; x.pf = x.pf || 'closed';
        mine = true;
        return true;
      });
      if (mine) await tg.send(msg.formClosed()).catch((e) => log(`closed message not sent: ${e.message}`));
    } else if (r.status === 'login_required') {
      let warn = false;
      await store.update(db, (s) => {
        const x = s.forms[fk];
        warn = false;
        if (!x) return false;
        x.chk = at;
        if (!x.pf) x.pf = 'login';
        if (at - (s.alarm.login || 0) >= LOGIN_WARN_EVERY) { s.alarm.login = at; warn = true; }
        return true;
      });
      if (warn) await tg.send(msg.googleLogin()).catch((e) => log(`login warning not sent: ${e.message}`));
    } else if (r.status !== 'ok') {
      await store.update(db, (s) => {
        const x = s.forms[fk];
        if (!x) return false;
        x.chk = at;
        if (fill) { x.pft = (x.pft || 0) + 1; if (x.pft >= PREFILL_TRIES && !x.pf) x.pf = 'error'; }
        return true;
      });
    } else if (fill) {
      // One pre-filled form per family, each in its own Chrome tab and its own message.
      const fams = familiesOf(cfg);
      const many = fams.length > 1;
      const made = fams.map((fam) => {
        const result = forms.answerForm(r.form, fam, at * 1000);
        return { fam, result, link: forms.prefillUrl(r.form, result.answers) };
      });
      let mine = false;
      let open = false;
      await store.update(db, (s) => {
        const x = s.forms[fk];
        mine = false;
        open = false;
        if (!x || x.pf === 'ok') return false;
        x.pf = 'ok'; x.chk = at;
        if (api.openUrl && !x.op && !x.ack) { x.op = at; open = true; }
        mine = true;
        return true;
      });
      if (!mine) continue;
      if (open) for (const m of made) openOnPc(api, m.link, log, m.fam.chromeProfile);
      let sentAny = false;
      for (const m of made) {
        try {
          await tg.send(msg.prefillMessage(r.form.title, m.result, many ? m.fam.label : null), {
            buttons: [linkRow(many ? `📝 افتح فورم ${m.fam.label}` : '📝 افتح الرابط المعبّى', m.link), ...(isActive(f, at) ? [ackRow(fk)] : [])],
          });
          sentAny = true;
          log(`pre-filled link sent: ${m.result.answers.length} answered, ${m.result.missing.filter((x) => x.required).length} required left`);
        } catch (e) {
          log(`pre-filled link not sent: ${e.message}`);
          if (sentAny) continue;
          await store.update(db, (s) => {
            const x = s.forms[fk];
            if (!x || x.pf !== 'ok') return false;
            delete x.pf; x.pft = (x.pft || 0) + 1;
            return true;
          });
          break;
        }
      }
    } else {
      await store.update(db, (s) => { const x = s.forms[fk]; if (!x) return false; x.chk = at; return true; });
    }
  }
}

/** PC: when no pre-filled link can be made (yet), open the plain link in Chrome right away. */
async function openPlain({ cfg, db, now, api, log }) {
  if (!api.openUrl) return;
  const t0 = now();
  const opened = [];
  await store.update(db, (s) => {
    opened.length = 0;
    for (const f of Object.values(s.forms)) {
      if (f.op || !isActive(f, t0)) continue;
      const noPrefill = !cfg.prefill || f.pf === 'login' || f.pf === 'error' || (f.pft || 0) >= 1;
      if (!noPrefill) continue;
      f.op = t0;
      opened.push(f.u);
    }
    return opened.length > 0;
  });
  // One tab per family, so each family has its own form to fill.
  const fams = familiesOf(cfg);
  for (const u of opened) {
    const url = unseal(cfg.formsSecret, u);
    for (const fam of fams.length ? fams : [{}]) openOnPc(api, url, log, fam.chromeProfile || null);
  }
}

// ---------- one pass, and the alarm loop ----------

let lastSound = 0;

// Slow work runs in the background: a call is answered after 20-30 s and reading a form can take
// a minute, while ✅ presses, reminders, phone alerts and the PC sound must keep a 5-second pace.
// Each runner (one cfg) runs at most one job of each kind; a pass waits for them only briefly.
const JOB_WAIT_MS = 3000;
const jobs = new WeakMap(); // cfg -> Map(name -> promise)

function background(ctx, name, fn) {
  if (!jobs.has(ctx.cfg)) jobs.set(ctx.cfg, new Map());
  const mine = jobs.get(ctx.cfg);
  if (!mine.has(name)) {
    const p = Promise.resolve().then(fn)
      .catch((e) => ctx.log(`${name}: ${e.message}`))
      .finally(() => mine.delete(name));
    mine.set(name, p);
  }
  return mine.get(name);
}

/** Waits a little for the given jobs: quick ones finish within the pass, slow ones carry on. */
async function briefly(list) {
  let timer;
  await Promise.race([
    Promise.all(list),
    new Promise((r) => { timer = setTimeout(r, JOB_WAIT_MS); }),
  ]);
  clearTimeout(timer);
}

/** Waits for this runner's background jobs (before reading the results or exiting). */
function settle(ctx) {
  const mine = jobs.get(ctx.cfg);
  return mine ? Promise.all([...mine.values()]) : Promise.resolve();
}

/** Calls, reminders and phone alerts, each in the background. */
function ring(ctx) {
  return briefly([
    background(ctx, 'call', () => maybeCall(ctx)),
    background(ctx, 'remind', () => maybeRemind(ctx)),
  ]);
}

/**
 * Everything that must happen on every pass, even when Facebook could not be read.
 * @returns {Promise<boolean>} true while a link is ringing (the caller then polls every few seconds)
 */
async function tick(ctx) {
  if (!ctx.cfg.formsSecret) return false;
  const t0 = ctx.now();
  const { state } = await ctx.db.load();
  const list = Object.values(state.forms || {});
  const live = list.some((f) => !f.q && !f.ack && !f.end && f.card);
  const fillable = ctx.cfg.prefill && list.some((f) => !f.q && !f.ack && f.card && !['ok', 'closed', 'error'].includes(f.pf) && t0 - f.t < PREFILL_AGE);
  if (!live && !fillable) return false;
  if (live) {
    await processUpdates({ ...ctx, state });
    await finishExpired(ctx);
    // PC: an alarm sound from the speakers, for whoever is at home (stops with ✅ like the rest).
    if (ctx.api.alarmSound && Date.now() - lastSound >= SOUND_MS) {
      const { state: now2 } = await ctx.db.load();
      if (activeKeys(now2, ctx.now()).length) { lastSound = Date.now(); ctx.api.alarmSound(); }
    }
  }
  // Calling, reminding and reading the form at the same time: none waits for another.
  await Promise.all([
    live ? ring(ctx) : null,
    live ? maybeDispatch(ctx) : null,
    briefly([background(ctx, 'form', () => prefill(ctx).then(() => openPlain(ctx)))]),
  ]);
  return live;
}

/** GitHub alarm job: reads button presses every few seconds and calls on time. */
async function loop(ctx, { maxMs = LOOP_MS, pollMs = POLL_MS } = {}) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    await processUpdates(ctx);
    await finishExpired(ctx);
    await ring(ctx);
    const { state } = await ctx.db.load();
    if (!activeKeys(state, ctx.now()).length) {
      await settle(ctx);
      ctx.log('alarm loop: nothing left to call about');
      return;
    }
    await sleep(pollMs);
  }
  await settle(ctx);
  ctx.log('alarm loop: time limit');
}

async function main() {
  const { readConfig, buildContext } = require('./monitor');
  const cfg = readConfig();
  if (!cfg.token || !cfg.chatIds.length) throw new Error('TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing');
  const ctx = buildContext(cfg);
  await loop({ ...ctx, api: { ...ctx.api, dispatch: null, openUrl: null, alarmSound: null } });
}

if (require.main === module) {
  main().catch((e) => {
    console.log(new Date().toISOString(), `FAILED: ${e.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  handlePosts, processUpdates, maybeCall, maybeRemind, finishExpired, maybeDispatch, prefill, openPlain, tick, loop, settle,
  formKey, seal, unseal, isStopText, isActive, activeKeys, safeFormUrl,
  CALL_GAP, LIMIT_GAP, REMIND_GAP, MAX_CALLS, WINDOW, POLL_MS,
};

'use strict';
// Registration links (Google Forms). The moment a post with one appears:
//   1. a card: the link + the family's data (tap to copy) + a "✅ سجلت" button;
//   2. a phone call (CallMeBot) and a Telegram reminder about every 2 minutes, until someone
//      presses ✅ (or writes "سجلت"), the form closes, or 45 minutes pass;
//   3. on the PC (signed-in Google profile): the form is read and a pre-filled link is sent.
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
const CALL_GAP = 110;             // seconds between two calls
const MAX_CALLS = 20;
const WINDOW = 45 * 60;           // calls stop 45 minutes after the link appeared
const LINK_AGE = 3 * 86400;       // links in posts up to 3 days old are watched (edits add links)
const PREFILL_AGE = 6 * 3600;     // a pre-filled link is still useful hours later
const PREFILL_TRIES = 3;
const RECHECK = 10 * 60;          // PC: is the form still open? / retry after a Google sign-in
const LOGIN_WARN_EVERY = 6 * 3600;
const POLL_MS = 8000;             // alarm loop: how often button presses are read
const LOOP_MS = 44 * 60 * 1000;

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
//   cc?/by?: card claim, card?: card sent at, calls?: n, ack?: stopped at, ackBy?, end?: timed out at,
//   pf?: 'ok'|'login'|'closed'|'error' (pre-fill), pft?: tries, chk?: last form check }

const isActive = (f, now) => !f.q && !f.ack && !f.end && !!f.card && now - f.t < WINDOW && (f.calls || 0) < MAX_CALLS;
const activeKeys = (s, now) => Object.keys(s.forms || {}).filter((k) => isActive(s.forms[k], now));
const ackRow = (fk) => [{ text: '✅ سجلت', callback_data: `ack:${fk}` }];
const linkRow = (text, url) => [{ text, url }];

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
      await tg.send(msg.formCard(url, hit ? firstLine(hit.post.text) : '', cfg.family), {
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

/** Reads button presses and replies; stops the calls for the forms the family dealt with. */
async function processUpdates({ db, tg, now, log }) {
  let updates;
  try { updates = await tg.readUpdates(); } catch (e) { log(`updates not read: ${e.message}`); return 0; }
  if (!updates.length) return 0;
  const t0 = now();
  const keys = new Set();
  const presses = [];
  let all = false;
  for (const u of updates) {
    if (u.type === 'button' && /^ack:[0-9a-f]+$/.test(u.data || '')) { keys.add(u.data.slice(4)); presses.push(u.id); }
    else if (u.type === 'text' && isStopText(u.text)) all = true;
  }
  if (!keys.size && !all) return 0;
  let stopped = 0;
  await store.update(db, (s) => {
    stopped = 0;
    for (const [fk, f] of Object.entries(s.forms)) {
      if (f.q || f.ack) continue;
      if (keys.has(fk) || (all && !f.end && t0 - f.t < WINDOW)) { f.ack = t0; f.ackBy = 'family'; stopped++; }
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

/** Places the next call if one is due. The state decides who calls, so calls never overlap. */
async function maybeCall({ cfg, db, tg, now, api, log }) {
  const t0 = now();
  let due = null;
  const { state } = await store.update(db, (s) => {
    due = null;
    if (t0 - (s.alarm.last || 0) < CALL_GAP) return false;
    const keys = activeKeys(s, t0);
    if (!keys.length) return false;
    for (const k of keys) s.forms[k].calls = (s.forms[k].calls || 0) + 1;
    const newest = keys.sort((a, b) => s.forms[b].t - s.forms[a].t)[0];
    s.alarm.last = t0;
    due = { fk: newest, n: s.forms[newest].calls };
    return true;
  });
  if (!due) return { called: false, state };
  log(`alarm: call ${due.n}/${MAX_CALLS}`);
  const [results] = await Promise.all([
    api.placeCalls({ users: cfg.callUsers, text: CALL_TEXT, log }),
    // The card itself was the first notification.
    due.n > 1 ? tg.send(msg.reminder(due.n, MAX_CALLS), { buttons: [ackRow(due.fk)] }).catch((e) => log(`reminder not sent: ${e.message}`)) : null,
  ]);
  // Tell the family once per link if the calls cannot ring (CallMeBot not authorized).
  if (due.n === 1 && (results || []).some((r) => r.unauthorized)) {
    await tg.send(msg.callsNotAuthorized()).catch(() => {});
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
    const stalled = t0 - (s.alarm.last || 0) > 5 * 60;
    if (t0 - (s.alarm.disp || 0) < (stalled ? 5 * 60 : WINDOW)) return false;
    s.alarm.disp = t0;
    go = true;
    return true;
  });
  if (go) log(`alarm loop ${(await api.dispatch()) ? 'started' : 'could not be started'}`);
}

// ---------- 4. pre-filled link (PC) ----------

async function prefill({ cfg, db, tg, now, api, log }) {
  if (!cfg.prefill) return;
  const t0 = now();
  const { state } = await db.load();
  for (const [fk, f] of Object.entries(state.forms)) {
    if (f.q || f.ack || !f.card || !f.u) continue;
    const retry = f.pf === 'login' && t0 - (f.chk || 0) >= RECHECK;
    const fill = (!f.pf || retry) && t0 - f.t < PREFILL_AGE && (f.pft || 0) < PREFILL_TRIES;
    const check = f.pf === 'ok' && isActive(f, t0) && t0 - (f.chk || 0) >= RECHECK;
    if (!fill && !check) continue;

    const url = unseal(cfg.formsSecret, f.u);
    const resolved = url && await api.resolveForm(url).catch(() => null);
    const r = resolved ? await api.readForm(resolved, { profileDir: cfg.googleProfile, channel: cfg.channel }) : { status: 'error' };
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
      const result = forms.answerForm(r.form, cfg.family, at * 1000);
      const link = forms.prefillUrl(r.form, result.answers);
      let mine = false;
      await store.update(db, (s) => {
        const x = s.forms[fk];
        mine = false;
        if (!x || x.pf === 'ok') return false;
        x.pf = 'ok'; x.chk = at;
        mine = true;
        return true;
      });
      if (!mine) continue;
      try {
        await tg.send(msg.prefillMessage(r.form.title, result), {
          buttons: [linkRow('📝 افتح الرابط المعبّى', link), ...(isActive(f, at) ? [ackRow(fk)] : [])],
        });
        log(`pre-filled link sent: ${result.answers.length} answered, ${result.missing.filter((m) => m.required).length} required left`);
      } catch (e) {
        log(`pre-filled link not sent: ${e.message}`);
        await store.update(db, (s) => {
          const x = s.forms[fk];
          if (!x || x.pf !== 'ok') return false;
          delete x.pf; x.pft = (x.pft || 0) + 1;
          return true;
        });
      }
    } else {
      await store.update(db, (s) => { const x = s.forms[fk]; if (!x) return false; x.chk = at; return true; });
    }
  }
}

// ---------- one pass, and the GitHub loop ----------

/** Everything that must happen on every run, even when Facebook could not be read. */
async function tick(ctx) {
  if (!ctx.cfg.formsSecret) return;
  const t0 = ctx.now();
  const { state } = await ctx.db.load();
  const list = Object.values(state.forms || {});
  const live = list.some((f) => !f.q && !f.ack && !f.end && f.card);
  const fillable = ctx.cfg.prefill && list.some((f) => !f.q && !f.ack && f.card && f.pf !== 'ok' && f.pf !== 'closed' && f.pf !== 'error' && t0 - f.t < PREFILL_AGE);
  if (!live && !fillable) return;
  if (live) {
    await processUpdates(ctx);
    await finishExpired(ctx);
    await maybeCall(ctx);
    await maybeDispatch(ctx);
  }
  await prefill(ctx);
}

/** GitHub alarm job: reads button presses every few seconds and calls on time, for up to 44 minutes. */
async function loop(ctx, { maxMs = LOOP_MS, pollMs = POLL_MS } = {}) {
  const start = Date.now();
  let nextCall = 0;
  while (Date.now() - start < maxMs) {
    if (await processUpdates(ctx)) nextCall = 0;
    if (ctx.now() >= nextCall) {
      await finishExpired(ctx);
      const { state } = await maybeCall(ctx);
      if (!activeKeys(state, ctx.now()).length) { ctx.log('alarm loop: nothing left to call about'); return; }
      nextCall = (state.alarm.last || 0) + CALL_GAP;
    }
    await sleep(pollMs);
  }
  ctx.log('alarm loop: time limit');
}

async function main() {
  const { readConfig, buildContext } = require('./monitor');
  const cfg = readConfig();
  if (!cfg.token || !cfg.chatIds.length) throw new Error('TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing');
  const ctx = buildContext(cfg);
  await loop({ ...ctx, api: { ...ctx.api, dispatch: null } });
}

if (require.main === module) {
  main().catch((e) => {
    console.log(new Date().toISOString(), `FAILED: ${e.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  handlePosts, processUpdates, maybeCall, finishExpired, maybeDispatch, prefill, tick, loop,
  formKey, seal, unseal, isStopText, isActive, activeKeys,
  CALL_GAP, MAX_CALLS, WINDOW,
};

'use strict';
// One check. Runs every 2 minutes on the PC (full view) and every 5 minutes on GitHub (newest post only).
//
//   1. Light check: one HTTP request returns the newest post (~190 KB, no browser).
//   2. Full view (PC only): if something is newer than the "verified" watermark, open a real browser
//      and scroll until two already-known posts appear, so no post in between can be missed.
//   3. Claim new posts in the shared state (compare-and-swap), send them, then mark them as sent.
//      A claim that is not confirmed within 10 minutes is released, so a crash never loses a post,
//      and two runners can never send the same post.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const facebook = require('./facebook');
const { createTelegram } = require('./telegram');
const store = require('./store');
const msg = require('./messages');
const alarm = require('./alarm');
const forms = require('./forms');
const { loadFamilies } = require('./family');
const { placeCalls } = require('./callmebot');
const { createNtfy } = require('./ntfy');

const CLAIM_TTL = 10 * 60;       // seconds
const FULL_EVERY = 60 * 60;      // PC: full view at least hourly (catches edits of older posts)
const EDIT_WINDOW = 3 * 86400;   // edits are reported for posts up to 3 days old
const GAP_ALERT_EVERY = 6 * 3600;

const log = (...a) => console.log(new Date().toISOString(), ...a); // never log post content: GitHub logs are public
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

function readConfig(env = process.env) {
  const runner = env.RUNNER || 'local';
  const families = loadFamilies(env.FAMILY_DATA);
  const family = families[0] || null;
  const googleProfile = env.GOOGLE_PROFILE || null;
  return {
    family,
    families,                                  // each: its own card section, pre-filled form and Chrome tab
    callUsers: list(env.CALL_USERS),           // Telegram usernames CallMeBot may call
    ntfyTopic: env.NTFY_TOPIC || null,         // secret ntfy topic for loud phone alerts
    pcSound: env.PC_SOUND === '1',             // PC: alarm sound from the speakers
    googleProfile,                             // PC: the bot's Chrome profile, signed in to Google (reads forms)
    formsChannel: env.FORMS_BROWSER || 'chrome',
    formsSecret: env.TELEGRAM_BOT_TOKEN || null, // encrypts form links in the public state
    prefill: env.FULL_VIEW === '1' && !!family && !!googleProfile,
    chromePath: env.CHROME_PATH || null,       // PC: open registration links in the family's own Chrome
    chromeProfile: env.CHROME_PROFILE || null, //     profile folder, e.g. "Profile 94"
    runSeconds: Number(env.RUN_SECONDS) || 0,  // PC: keep checking for this long (the task starts every minute)
    checkEvery: Math.max(20, Number(env.CHECK_EVERY) || 30),
    runner,
    runId: `${runner}-${crypto.randomBytes(4).toString('hex')}`,
    profileUrl: env.PROFILE_URL,
    token: env.TELEGRAM_BOT_TOKEN,
    chatIds: list(env.TELEGRAM_CHAT_ID),
    dryRun: env.DRY_RUN === '1',
    fullView: env.FULL_VIEW === '1',   // this machine can load the whole timeline (home connection)
    alerts: env.ALERTS === '1',        // this runner reports outages (the always-on one)
    channel: env.BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome'),
    stateRepo: env.STATE_REPO || null,
    githubToken: env.GITHUB_TOKEN || null,
    stateFile: env.STATE_FILE || path.join(__dirname, '..', 'state', 'state.json'),
    localDir: env.LOCAL_DIR || null,
    committerEmail: env.COMMITTER_EMAIL || null,
    maxScrolls: Number(env.MAX_SCROLLS) || 25,
    alertAfterMin: Number(env.ALERT_AFTER_MIN) || 15,
    reportHour: 9,
  };
}

/** Small local memory for things only this machine needs (not shared, not committed). */
function localMemory(dir) {
  const file = dir ? path.join(dir, 'local.json') : null;
  let data = {};
  if (file) { try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* first run */ } }
  return {
    get: (k) => data[k],
    set: (k, v) => {
      data[k] = v;
      if (file) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); }
    },
  };
}

const byTime = (posts) => [...posts].sort((a, b) => (a.time || 0) - (b.time || 0));
const maxTime = (posts) => Math.max(0, ...posts.map((p) => p.time || 0));

/** Can this run take responsibility for announcing the post with this state entry? */
function claimable(e, now, runId) {
  if (!e) return true;
  if (e.s || e.q) return false;           // already sent / quiet
  if (!('c' in e)) return false;          // known without a claim (legacy)
  if (e.by === runId) return true;        // ours (a retried write)
  return now - e.c > CLAIM_TTL;           // released or abandoned claim
}

async function runCheck({ cfg, db, tg, fb, local, now = msg.nowSec, alarmCtx = null }) {
  const t0 = now();
  let { state } = await db.load();
  const startedAt = state.startedAt;
  const anchor = Math.max(state.verifiedUpTo || 0, startedAt || 0);
  const result = { ok: false, sent: 0, edits: 0, cards: 0, full: false, telegramFailed: false };

  /** Claims new posts (atomic, oldest first), sends them, then confirms (or releases for a retry). */
  async function announce(list) {
    const claimed = [];
    ({ state } = await store.update(db, (s) => {
      claimed.length = 0;
      let changed = false;
      for (const p of byTime(list)) {
        const k = store.key(p.id);
        const e = s.posts[k];
        if (!claimable(e, t0, cfg.runId)) continue;
        const isNew = (p.time || t0) >= s.startedAt - 600;
        if (!isNew) { s.posts[k] = { t: p.time, h: store.textHash(p.text), q: 1 }; changed = true; continue; }
        claimed.push(p);
        if (e && e.by === cfg.runId) continue;
        s.posts[k] = { t: p.time, h: store.textHash(p.text), c: t0, by: cfg.runId };
        changed = true;
      }
      return changed;
    }));
    const sent = new Set();
    for (const p of claimed) {
      try {
        await tg.send(msg.postMessage(p, 'new'), { photos: p.photos });
        sent.add(p.id);
      } catch (e) {
        result.telegramFailed = true;
        log(`telegram failed: ${e.message}`);
        break;
      }
    }
    if (claimed.length) {
      const at = now();
      ({ state } = await store.update(db, (s) => {
        let changed = false;
        for (const p of claimed) {
          const e = s.posts[store.key(p.id)];
          if (!e || e.by !== cfg.runId || e.s) continue;
          if (sent.has(p.id)) { e.s = at; delete e.c; delete e.by; } else { e.c = 0; } // c=0: free for the next run
          changed = true;
        }
        return changed;
      }));
    }
    result.sent += sent.size;
  }

  /** Registration links: the card, then the first call and the pre-filled link right away (alarm.js). */
  async function registerLinks(list, edited = new Set()) {
    if (!cfg.formsSecret || result.telegramFailed) return;
    try {
      const r = await alarm.handlePosts({ cfg, db, tg, posts: list, edited, now, log });
      result.cards += r.cards;
      if (r.cards && alarmCtx) await alarm.tick(alarmCtx);
    } catch (e) {
      log(`registration links: ${e.message}`);
    }
  }

  // ---- 1. light check ----
  const quick = await fb.fetchNewest(cfg.profileUrl);
  log(`light: ${quick.posts.length} post(s) in ${(quick.ms / 1000).toFixed(1)}s${quick.reason ? `, problem=${quick.reason}` : ''}`);
  const byId = new Map(quick.posts.map((p) => [p.id, p]));

  // ---- fast path: a new newest post goes out before anything slow (registration closes in minutes) ----
  if (startedAt && quick.posts.length) {
    const fresh = quick.posts.filter((p) => claimable(state.posts[store.key(p.id)], t0, cfg.runId));
    if (fresh.length) {
      await announce(fresh);
      await registerLinks(fresh);
    }
  }

  // ---- 2. full view when continuity is not yet verified ----
  const stale = Object.values(state.posts).some((e) => 'c' in e && !e.s && !e.q && t0 - e.c > CLAIM_TTL);
  const offline = quick.reason === 'network';
  const wantFull = !offline && (cfg.fullView
    ? (!startedAt || !byId.size || maxTime(quick.posts) > anchor || stale || t0 - (local.get('lastFullAt') || 0) > FULL_EVERY)
    : !byId.size); // limited runners use the browser only as a fallback
  let full = null;
  if (wantFull) {
    const enough = (map) => {
      if (!startedAt) return map.size >= 8;
      let older = 0;
      for (const p of map.values()) if (p.time && p.time <= anchor) older++;
      return older >= 2; // two, because a pinned old post can sit at the top
    };
    full = await fb.fetchTimeline({ profileUrl: cfg.profileUrl, enough });
    log(`full: ${full.posts.length} post(s) in ${(full.ms / 1000).toFixed(1)}s, ${full.scrolls} scrolls, reached=${full.reached}, timeline requests=${full.gql || 0} refused=${full.limited || 0}${full.reason ? `, problem=${full.reason}` : ''}`);
    for (const p of full.posts) byId.set(p.id, p);
    if (cfg.fullView && full.posts.length) local.set('lastFullAt', t0);
    result.full = true;
  }
  const posts = byTime(byId.values());

  // ---- page could not be read ----
  if (!posts.length) {
    const reason = (full && full.reason) || quick.reason || 'no_posts';
    if (cfg.alerts && !offline) {
      let alert = false;
      let minutes = 0;
      await store.update(db, (s) => {
        alert = false;
        const r = s.runners[cfg.runner] || (s.runners[cfg.runner] = {});
        if (!r.failingSince) { r.failingSince = t0; r.failReason = reason; return true; }
        minutes = (t0 - r.failingSince) / 60;
        if (!r.downAlertSent && minutes >= cfg.alertAfterMin) { r.downAlertSent = true; r.failReason = reason; alert = true; return true; }
        return false;
      });
      if (alert) { await tg.send(msg.downAlert(reason, minutes, cfg.profileUrl)); log('down alert sent'); }
    }
    return result;
  }
  result.ok = true;

  // ---- page readable again ----
  if (cfg.alerts && state.runners[cfg.runner] && state.runners[cfg.runner].failingSince) {
    let notify = false;
    let minutes = 0;
    await store.update(db, (s) => {
      const r = s.runners[cfg.runner];
      if (!r || !r.failingSince) return false;
      minutes = (t0 - r.failingSince) / 60;
      notify = !!r.downAlertSent;
      delete s.runners[cfg.runner];
      return true;
    });
    if (notify) { await tg.send(msg.recovered(minutes)); log('recovery message sent'); }
  }

  // ---- first run ever: remember what is there, announce nothing old ----
  if (!startedAt) {
    let won = false;
    await store.update(db, (s) => {
      won = false;
      if (s.startedAt) return false;
      s.startedAt = t0;
      s.verifiedUpTo = cfg.fullView && full && full.reached ? maxTime(posts) : 0;
      for (const p of posts) s.posts[store.key(p.id)] = { t: p.time, h: store.textHash(p.text), q: 1 };
      s.lastReportDate = msg.gazaClock().day;
      won = true;
      return true;
    });
    if (won) {
      const latest = posts[posts.length - 1];
      await tg.send(msg.welcome(latest.author));
      await tg.send(msg.postMessage(latest, 'sample'), { photos: latest.photos });
      log(`started: remembered ${posts.length} existing posts`);
    }
    return result;
  }

  // ---- 3. everything else that is new (posts the light check could not see) ----
  if (!result.telegramFailed) await announce(posts);

  // ---- edits (e.g. the registration link added to a post later) ----
  const edited = new Set();
  if (!result.telegramFailed) {
    for (const p of posts) {
      if (!p.text || !p.time || t0 - p.time > EDIT_WINDOW) continue;
      const h = store.textHash(p.text);
      const e0 = state.posts[store.key(p.id)];
      if (!e0 || e0.h === h || !(e0.s || e0.q)) continue;
      const old = e0.h;
      let mine = false;
      await store.update(db, (s) => {
        mine = false;
        const e = s.posts[store.key(p.id)];
        if (!e || e.h !== old) return false;
        e.h = h;
        mine = true;
        return true;
      });
      if (!mine) continue;
      try {
        await tg.send(msg.postMessage(p, 'edit'));
        result.edits++;
        edited.add(p.id);
      } catch (err) {
        result.telegramFailed = true;
        log(`telegram failed: ${err.message}`);
        await store.update(db, (s) => {
          const e = s.posts[store.key(p.id)];
          if (!e || e.h !== h) return false;
          e.h = old; // report it again next run
          return true;
        });
        break;
      }
    }
  }

  // ---- registration links in any post, including ones added by an edit ----
  await registerLinks(posts, edited);

  // ---- move the "verified" watermark (full view only) ----
  if (cfg.fullView && full && full.posts.length && !result.telegramFailed) {
    const burstTooBig = !full.reached && full.posts.length >= 6; // loaded a lot, still no known post
    if (full.reached || burstTooBig) {
      let warn = false;
      await store.update(db, (s) => {
        warn = false;
        let changed = false;
        const m = maxTime(posts);
        if (m > (s.verifiedUpTo || 0)) { s.verifiedUpTo = m; changed = true; }
        if (burstTooBig && t0 - (s.gapAlertAt || 0) > GAP_ALERT_EVERY) { s.gapAlertAt = t0; warn = true; changed = true; }
        return changed;
      });
      if (warn) await tg.send(msg.gapWarning(cfg.profileUrl));
    } else {
      log('full view could not load older posts this time');
    }
  }

  // ---- quiet daily report: silence never goes unnoticed ----
  const clock = msg.gazaClock(new Date(t0 * 1000));
  if (clock.hour >= cfg.reportHour && state.lastReportDate !== clock.day) {
    let mine = false;
    const { state: s2 } = await store.update(db, (s) => {
      mine = false;
      if (s.lastReportDate === clock.day) return false;
      s.lastReportDate = clock.day;
      mine = true;
      return true;
    });
    if (mine) {
      const entries = Object.values(s2.posts);
      const count = entries.filter((v) => (v.s || 0) >= t0 - 86400).length;
      await tg.send(msg.dailyReport(count, maxTime(entries.map((v) => ({ time: v.t })))), { silent: true });
      log('daily report sent');
    }
  }

  log(`done: new=${result.sent} edits=${result.edits} full=${result.full}`);
  return result;
}

/** Starts the GitHub alarm loop (.github/workflows/alarm.yml) through the official REST API. */
async function dispatchAlarm(cfg) {
  try {
    const res = await fetch(`https://api.github.com/repos/${cfg.stateRepo}/actions/workflows/alarm.yml/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.githubToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'post-alerts',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ref: 'main' }),
      signal: AbortSignal.timeout(20000),
    });
    return res.status === 204;
  } catch (_) {
    return false;
  }
}

/** PC: one Windows alarm sound (about 10 s), in the background. */
function playAlarm() {
  const wav = path.join(process.env.WINDIR || 'C:\\Windows', 'Media', 'Alarm01.wav');
  if (!fs.existsSync(wav)) return;
  spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(New-Object Media.SoundPlayer '${wav}').PlaySync()`],
    { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

/** The shared pieces every entry point needs (monitor.js and alarm.js). */
function buildContext(cfg) {
  const db = cfg.dryRun || !cfg.stateRepo
    ? new store.FileStore(cfg.stateFile)
    : new store.GitHubStore({
      repo: cfg.stateRepo,
      token: cfg.githubToken,
      runner: cfg.runner,
      committer: cfg.committerEmail ? { name: 'post-alerts', email: cfg.committerEmail } : null,
    });
  const tg = createTelegram({ token: cfg.token, chatIds: cfg.chatIds, dryRun: cfg.dryRun });
  const phone = cfg.ntfyTopic && !cfg.dryRun ? createNtfy({ topic: cfg.ntfyTopic, log }) : null;
  const api = {
    phoneAlert: phone ? phone.push : null,
    phoneAcks: phone ? phone.acks : null,
    alarmSound: cfg.pcSound && !cfg.dryRun && process.platform === 'win32' ? playAlarm : null,
    placeCalls: cfg.dryRun ? async () => { log('[dry-run] call skipped'); return []; } : placeCalls,
    dispatch: !cfg.dryRun && cfg.stateRepo && cfg.githubToken ? () => dispatchAlarm(cfg) : null,
    resolveForm: forms.resolveForm,
    readForm: forms.readForm,
    // PC: a new tab in the family's own Chrome profile (no shell; alarm.js only passes form links).
    // A family may have its own profile (a form that takes one answer per Google account).
    openUrl: !cfg.dryRun && cfg.chromePath && cfg.chromeProfile
      ? (url, profile) => spawn(cfg.chromePath, [`--profile-directory=${profile || cfg.chromeProfile}`, url], { detached: true, stdio: 'ignore' }).unref()
      : null,
  };
  return { cfg, db, tg, api, log, now: msg.nowSec };
}

async function main() {
  const cfg = readConfig();
  if (!cfg.profileUrl) throw new Error('PROFILE_URL is missing');
  if (!cfg.dryRun && (!cfg.token || !cfg.chatIds.length)) throw new Error('TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing');

  const ctx = buildContext(cfg);
  const { db, tg } = ctx;
  const fb = {
    fetchNewest: (url) => facebook.fetchNewest(url),
    fetchTimeline: (opts) => facebook.fetchTimeline({
      channel: cfg.channel,
      profileDir: cfg.localDir ? path.join(cfg.localDir, 'browser') : null,
      maxScrolls: cfg.maxScrolls,
      ...opts,
    }),
  };
  const local = localMemory(cfg.localDir);

  // GitHub: one check. PC: the task starts every minute and checks every `checkEvery` seconds for
  // `runSeconds`; while a registration link is ringing it also reads ✅ presses every 5 seconds.
  const start = Date.now();
  const end = start + cfg.runSeconds * 1000;
  let nextCheck = start;
  let failed = false;
  for (;;) {
    if (Date.now() >= nextCheck) {
      nextCheck = Date.now() + cfg.checkEvery * 1000;
      try {
        const r = await runCheck({ cfg, db, tg, fb, local, alarmCtx: ctx });
        if (r.telegramFailed) failed = true;
      } catch (e) {
        log(`FAILED: ${e.message}`); // our messages never contain the token or the profile link
        failed = true;
      }
    }
    // Calls and button presses go on even if Facebook could not be read this time.
    const live = await alarm.tick(ctx).catch((e) => { log(`alarm: ${e.message}`); return false; });
    const left = end - Date.now();
    if (left <= 0 || (!live && nextCheck >= end)) break;
    await sleep(Math.max(0, Math.min(live ? alarm.POLL_MS : nextCheck - Date.now(), left)));
  }
  await alarm.settle(ctx); // a call still waiting for CallMeBot's answer, or a form being read
  if (failed) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((e) => {
    log(`FAILED: ${e.message}`); // our messages never contain the token or the profile link
    process.exitCode = 1;
  });
}

module.exports = { runCheck, readConfig, buildContext, claimable };

'use strict';
// One check: read the profile, send every post not announced yet to Telegram, remember it.
// Run on a schedule (GitHub Actions, every few minutes).

const path = require('path');
const { fetchPosts } = require('./facebook');
const { createTelegram } = require('./telegram');
const store = require('./state');

const env = process.env;
const cfg = {
  profileUrl: env.PROFILE_URL,
  token: env.TELEGRAM_BOT_TOKEN,
  chatIds: String(env.TELEGRAM_CHAT_ID || '').split(',').map((s) => s.trim()).filter(Boolean),
  dryRun: env.DRY_RUN === '1',
  channel: env.BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome'),
  stateFile: env.STATE_FILE || path.join(__dirname, '..', 'state', 'state.json'),
  maxScrolls: Number(env.MAX_SCROLLS) || 25,
  alertAfterMin: Number(env.ALERT_AFTER_MIN) || 15,
  reportHour: 9, // Gaza time
};

const TZ = 'Asia/Gaza';
const IMPORTANT = /رابط|روابط|تسجيل|سجل|استمار|فورم|كوبون|كابون|توزيع|\bform|\blink/i;
const REASONS = {
  login_wall: 'فيسبوك طلب تسجيل دخول',
  no_posts: 'ما ظهرت منشورات',
  timeout: 'الصفحة ما حمّلت بالوقت',
  browser_error: 'خطأ في المتصفح',
};

const nowSec = () => Math.floor(Date.now() / 1000);
const log = (...a) => console.log(new Date().toISOString(), ...a); // never log post content: logs are public

// ---------- formatting ----------

const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const trunc = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

function fmtTime(sec) {
  return new Intl.DateTimeFormat('ar-u-nu-latn', {
    timeZone: TZ, weekday: 'long', day: 'numeric', month: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(new Date(sec * 1000));
}

function duration(minutes) {
  const m = Math.max(0, Math.round(minutes));
  if (m < 1) return 'أقل من دقيقة';
  if (m < 60) return m === 1 ? 'دقيقة' : m === 2 ? 'دقيقتين' : m <= 10 ? `${m} دقائق` : `${m} دقيقة`;
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? 'ساعة' : h === 2 ? 'ساعتين' : h <= 10 ? `${h} ساعات` : `${h} ساعة`;
  const d = Math.round(h / 24);
  return d === 1 ? 'يوم' : d === 2 ? 'يومين' : d <= 10 ? `${d} أيام` : `${d} يوم`;
}

function gazaClock(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

function postMessage(p, kind) {
  const important = IMPORTANT.test(p.text) || (p.shared && IMPORTANT.test(p.shared.text));
  const head = {
    new: important ? '🔴 <b>منشور جديد مهم</b>' : '🆕 <b>منشور جديد</b>',
    edit: '✏️ <b>تعديل على منشور</b>',
    sample: '📌 <b>آخر منشور حالياً (مثال)</b>',
  }[kind];
  const lines = [`${head}${p.author ? ` · ${esc(p.author)}` : ''}`];
  if (p.time) lines.push(`🕒 ${esc(fmtTime(p.time))} · قبل ${duration((nowSec() - p.time) / 60)}`);
  lines.push('');

  if (p.text) lines.push(esc(trunc(p.text, 3000)));
  else if (p.photos.length) lines.push('(صورة بدون نص)');
  else if (p.hasVideo) lines.push('(فيديو بدون نص)');

  if (p.shared && (p.shared.text || p.shared.author)) {
    lines.push('', `↪️ <b>مشاركة${p.shared.author ? ` من ${esc(p.shared.author)}` : ''}</b>`);
    if (p.shared.text) lines.push(esc(trunc(p.shared.text, 700)));
  }
  if (p.links.length) lines.push('', '🔗 <b>روابط:</b>', ...p.links.map(esc));
  if (p.hasVideo) lines.push('', '🎥 فيه فيديو، بينشاف من المنشور.');
  lines.push('', `<a href="${esc(p.url)}">فتح المنشور على فيسبوك ↗</a>`);
  return lines.join('\n');
}

// ---------- main ----------

async function main() {
  if (!cfg.profileUrl) throw new Error('PROFILE_URL is missing');
  if (!cfg.dryRun && (!cfg.token || !cfg.chatIds.length)) throw new Error('TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing');

  const state = store.load(cfg.stateFile);
  const save = () => store.save(cfg.stateFile, state);
  const tg = createTelegram({ token: cfg.token, chatIds: cfg.chatIds, dryRun: cfg.dryRun });
  const firstRun = !state.startedAt;
  const prevNewest = state.newestTime;

  // Keep scrolling until two posts we already handled are loaded: then nothing newer can be missing.
  // (Two, because a pinned old post can sit at the top of the profile.)
  const enough = (posts) => {
    if (firstRun) return posts.size >= 8;
    let older = 0;
    for (const p of posts.values()) if (p.time !== null && p.time <= prevNewest) older++;
    return older >= 2;
  };

  // A single hiccup (slow load, temporary block) must not count as an outage: try twice.
  let res;
  for (let attempt = 1; attempt <= 2; attempt++) {
    res = await fetchPosts({ profileUrl: cfg.profileUrl, channel: cfg.channel, enough, maxScrolls: cfg.maxScrolls });
    log(`attempt ${attempt}: read ${res.posts.length} posts in ${(res.ms / 1000).toFixed(1)}s, ${res.scrolls} scrolls${res.reason ? `, problem=${res.reason}` : ''}`);
    if (res.posts.length) break;
  }

  // ----- page could not be read -----
  if (!res.posts.length) {
    if (!state.failingSince) state.failingSince = nowSec();
    state.failReason = res.reason || 'no_posts';
    const mins = (nowSec() - state.failingSince) / 60;
    if (!state.downAlertSent && mins >= cfg.alertAfterMin) {
      await tg.send([
        '⚠️ <b>المراقبة متوقفة مؤقتاً</b>',
        `السبب: ${esc(REASONS[state.failReason] || state.failReason)}، من ${duration(mins)}.`,
        '',
        `لحد ما ترجع، الصفحة من هون:\n${esc(cfg.profileUrl)}`,
        '',
        'رح يوصلك إشعار أول ما ترجع.',
      ].join('\n'));
      state.downAlertSent = true;
      log('down alert sent');
    }
    save();
    return;
  }

  // ----- page is readable again -----
  if (state.failingSince) {
    if (state.downAlertSent) {
      await tg.send(`✅ <b>رجعت المراقبة تشتغل</b> بعد توقف ${duration((nowSec() - state.failingSince) / 60)}.\nأي منشور نزل خلال التوقف رح يوصلك هلأ.`);
      log('recovery message sent');
    }
    state.failingSince = null;
    state.failReason = null;
    state.downAlertSent = false;
    save();
  }

  const byTime = [...res.posts].sort((a, b) => (a.time || 0) - (b.time || 0));

  // ----- first run: remember what is already there, announce nothing old -----
  if (firstRun) {
    state.startedAt = nowSec();
    for (const p of byTime) {
      state.posts[store.key(p.id)] = { t: p.time, h: store.textHash(p.text) };
      if (p.time) state.newestTime = Math.max(state.newestTime, p.time);
    }
    const latest = byTime[byTime.length - 1];
    const owner = latest.author ? ` <b>${esc(latest.author)}</b>` : '';
    await tg.send(`✅ <b>تم تشغيل المراقبة</b>\nمن هلأ، كل منشور جديد على صفحة${owner} رح يوصلك هون خلال دقائق، مع الصور والروابط.\n\nوهذا آخر منشور حالياً، مثال على شكل الإشعار 👇`);
    await tg.send(postMessage(latest, 'sample'), { photos: latest.photos });
    state.lastReportDate = gazaClock().day;
    save();
    log(`started: remembered ${byTime.length} existing posts`);
    return;
  }

  // ----- new posts, oldest first -----
  let sent = 0;
  for (const p of byTime) {
    const k = store.key(p.id);
    if (state.posts[k]) continue;
    const isNew = (p.time || nowSec()) >= state.startedAt - 600;
    if (isNew) {
      await tg.send(postMessage(p, 'new'), { photos: p.photos }); // throws -> post stays unsent and is retried next run
      sent++;
    }
    state.posts[k] = { t: p.time, h: store.textHash(p.text), ...(isNew ? { s: nowSec() } : {}) };
    if (p.time) state.newestTime = Math.max(state.newestTime, p.time);
    save();
  }

  // ----- edits to recent posts (e.g. a registration link added later) -----
  let edits = 0;
  for (const p of res.posts) {
    const rec = state.posts[store.key(p.id)];
    if (!rec || !p.text) continue;
    const h = store.textHash(p.text);
    if (rec.h === h) continue;
    if (p.time && nowSec() - p.time < 3 * 86400) {
      await tg.send(postMessage(p, 'edit'));
      edits++;
    }
    rec.h = h;
    save();
  }

  // ----- did we reach posts we had already seen? if not, something may be missing -----
  if (sent > 0) {
    const reachedOld = res.posts.some((p) => p.time !== null && p.time <= prevNewest);
    if (!reachedOld && nowSec() - state.gapAlertAt > 6 * 3600) {
      await tg.send(`⚠️ نزل منشورات كثير ورا بعض، وممكن يكون في منشور ما وصل هون. للتأكد، الصفحة من هون:\n${esc(cfg.profileUrl)}`);
      state.gapAlertAt = nowSec();
      save();
    }
  }

  // ----- quiet daily report, so silence never goes unnoticed -----
  const clock = gazaClock();
  if (clock.hour >= cfg.reportHour && state.lastReportDate !== clock.day) {
    const day = nowSec() - 86400;
    const count = Object.values(state.posts).filter((v) => (v.s || 0) >= day).length;
    const last = Math.max(0, ...Object.values(state.posts).map((v) => v.t || 0));
    const posts = count === 0 ? 'ما نزل ولا منشور جديد'
      : count === 1 ? 'وصلك منشور واحد'
        : count === 2 ? 'وصلك منشورين'
          : count <= 10 ? `وصلك ${count} منشورات` : `وصلك ${count} منشور`;
    const lines = ['☀️ <b>المراقبة شغالة</b>', `آخر 24 ساعة ${posts}.`];
    if (last) lines.push(`آخر منشور نزل: ${esc(fmtTime(last))}`);
    lines.push('', 'إذا يوم ما وصلتك هاي الرسالة الصبح، معناها في مشكلة.');
    await tg.send(lines.join('\n'), { silent: true });
    state.lastReportDate = clock.day;
    save();
    log('daily report sent');
  }

  log(`new=${sent} edits=${edits}`);
}

if (require.main === module) {
  main().catch((e) => {
    // Never print secrets: messages from our code do not contain the token or the profile.
    log(`FAILED: ${e.message}`);
    process.exitCode = 1;
  });
}

module.exports = { postMessage, duration, esc };

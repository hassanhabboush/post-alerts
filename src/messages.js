'use strict';
// Telegram message texts (Arabic, Palestinian dialect). HTML parse mode: only <b> and <a>.

const TZ = 'Asia/Gaza';
const IMPORTANT = /رابط|روابط|تسجيل|سجل|استمار|فورم|كوبون|كابون|توزيع|\bform|\blink/i;
const REASONS = {
  login_wall: 'فيسبوك طلب تسجيل دخول',
  no_posts: 'ما ظهرت منشورات',
  network: 'مشكلة اتصال',
  timeout: 'الصفحة ما حمّلت بالوقت',
  browser_error: 'خطأ في المتصفح',
};

const nowSec = () => Math.floor(Date.now() / 1000);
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

function countPosts(n) {
  if (n === 0) return 'ما نزل ولا منشور جديد';
  if (n === 1) return 'وصلك منشور واحد';
  if (n === 2) return 'وصلك منشورين';
  return n <= 10 ? `وصلك ${n} منشورات` : `وصلك ${n} منشور`;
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

const welcome = (author) => [
  '✅ <b>تم تشغيل المراقبة</b>',
  `من هلأ، كل منشور جديد${author ? ` لـ <b>${esc(author)}</b>` : ''} رح يوصلك هون خلال دقائق، مع الصور والروابط.`,
  '',
  'وهذا آخر منشور حالياً، مثال على شكل الإشعار 👇',
].join('\n');

const downAlert = (reason, minutes, profileUrl) => [
  '⚠️ <b>المراقبة متوقفة مؤقتاً</b>',
  `السبب: ${esc(REASONS[reason] || reason)}، من ${duration(minutes)}.`,
  '',
  `لحد ما ترجع، الصفحة من هون:\n${esc(profileUrl)}`,
  '',
  'رح يوصلك إشعار أول ما ترجع.',
].join('\n');

const recovered = (minutes) =>
  `✅ <b>رجعت المراقبة تشتغل</b> بعد توقف ${duration(minutes)}.\nأي منشور نزل خلال التوقف رح يوصلك هلأ.`;

const gapWarning = (profileUrl) =>
  `⚠️ نزل منشورات كثير ورا بعض، وممكن يكون في منشور ما وصل هون. للتأكد، الصفحة من هون:\n${esc(profileUrl)}`;

function dailyReport(sentLast24h, lastPostTime) {
  const lines = ['☀️ <b>المراقبة شغالة</b>', `آخر 24 ساعة ${countPosts(sentLast24h)}.`];
  if (lastPostTime) lines.push(`آخر منشور نزل: ${esc(fmtTime(lastPostTime))}`);
  lines.push('', 'إذا يوم ما وصلتك هاي الرسالة الصبح، معناها في مشكلة.');
  return lines.join('\n');
}

module.exports = {
  esc, trunc, fmtTime, duration, countPosts, gazaClock, nowSec,
  postMessage, welcome, downAlert, recovered, gapWarning, dailyReport,
};

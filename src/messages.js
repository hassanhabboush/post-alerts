'use strict';
// Telegram message texts (Arabic, Palestinian dialect). HTML parse mode: only <b> and <a>.
const { idValid } = require('./family');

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

// ---------- registration links ----------

const code = (v) => `<code>${esc(v)}</code>`;

function personLines(icon, label, p) {
  if (!p) return [];
  const extra = [p.id && `🪪 ${code(p.id)}${idValid(p.id) ? '' : ' ⚠️ رقم التحقق مش مزبوط، تأكد من الرقم'}`, p.dob && `🎂 ${code(`${p.dob.slice(8, 10)}/${p.dob.slice(5, 7)}/${p.dob.slice(0, 4)}`)}`].filter(Boolean);
  return [`${icon} ${label}: ${code(p.name)}`, ...(extra.length ? [extra.join(' · ')] : [])];
}

/**
 * Sent the moment a registration link appears: the link + each family's data, every value tap-to-copy.
 * @param fams one family or a list of them
 */
function formCard(url, postLine, fams) {
  const list = (Array.isArray(fams) ? fams : [fams]).filter(Boolean);
  const lines = ['🚨 <b>رابط تسجيل جديد!</b>'];
  if (postLine) lines.push(esc(trunc(postLine, 140)));
  lines.push(esc(url));
  for (const fam of list) {
    const head = list.length > 1 ? `👪 <b>${esc(fam.label)}</b>` : '<b>بياناتك</b>';
    lines.push('', `${head} (اضغط على أي قيمة بتنسخ):`);
    lines.push(...personLines('👨', 'الزوج', fam.husband), ...personLines('👩', 'الزوجة', fam.wife));
    if (fam.phone) lines.push(`📞 ${code(fam.phone)}`);
    if (fam.familySize) lines.push(`👪 عدد الأفراد: ${code(fam.familySize)}`);
    if (fam.areas.length) lines.push(`📍 المنطقة: ${fam.areas.length > 1 ? `اختار الموجود من ${fam.areas.map(esc).join(' / ')}` : esc(fam.areas[0])}`);
    if (fam.maritalStatus) lines.push(`💍 الحالة: ${esc(fam.maritalStatus)}`);
    lines.push(`❔ استلمت سابقاً: ${esc(fam.receivedBefore || 'لا')}`);
  }
  const times = list.length === 2 ? 'مرتين' : `${list.length} مرات`;
  const tabs = list.length > 1 ? `بيفتح على كروم ${times} (فورم لكل عائلة)، وكل رابط معبّى بيوصلك لحاله خلال ثواني` : 'بيفتح لحاله على كروم، والرابط المعبّى بيوصلك خلال ثواني';
  lines.push('', `إذا الجهاز شغال: الرابط ${tabs}. لما تخلص اضغط ✅ عشان توقف الاتصالات.`);
  return lines.join('\n');
}

function prefillMessage(title, result, label = null) {
  const lines = [`📝 <b>الفورم معبّى وجاهز${label ? `: ${esc(label)}` : ''}</b>`];
  if (title) lines.push(`<b>${esc(trunc(title, 120))}</b>`);
  if (result.filled.length) lines.push('', `✅ عبّيت: ${result.filled.map(esc).join('، ')}`);
  if (result.areaNote) lines.push(`📍 ${esc(result.areaNote)}`);
  for (const n of result.notes || []) lines.push(`⚠️ ${esc(n)}`);
  const req = result.missing.filter((m) => m.required);
  const opt = result.missing.filter((m) => !m.required);
  if (req.length) {
    lines.push('', '✍️ <b>لازم تعبيهم بإيدك:</b>');
    for (const m of req.slice(0, 12)) lines.push(`• ${esc(trunc(m.title, 90))}${m.options.length ? ` (${m.options.map(esc).join(' / ')})` : ''}`);
  }
  if (opt.length) lines.push('', `اختياري وما عبّيته: ${opt.slice(0, 8).map((m) => esc(trunc(m.title, 40))).join('، ')}`);
  lines.push('', 'افتح الرابط، راجع كل إشي، وبعدين اضغط إرسال.');
  return lines.join('\n');
}

const reminder = (minutes) => `⏰ <b>رابط التسجيل نزل من ${duration(minutes)}!</b>\nسجّل بسرعة، ولما تخلص اضغط ✅ سجلت عشان أوقف الاتصالات.`;
const alarmStopped = () => '✅ تمام، وقفت الاتصالات والتذكير.';
const alarmTimeout = (url, minutes) => `⏹ وقفت الاتصالات بعد ${duration(minutes)}. إذا لسا ما سجلت، الرابط:\n${esc(url)}`;
const formClosed = () => '🔒 الفورم انسكّر ووقف يستقبل تسجيلات، فوقفت الاتصالات.';
const callsNotAuthorized = () => '📵 الاتصالات ما بترن لأنه CallMeBot مش مفعّل لحسابك. افتح https://api2.callmebot.com/txt/auth.php ووافق، أو ابعت /start لـ @CallMeBot_txtbot، وخلي إعدادات تيليجرام ← الخصوصية ← المكالمات: الكل.';
const callsNeedChat = (bot) => `📵 الاتصال ما رن: CallMeBot بطلب تبعت رسالة وحدة (مثلاً «مرحبا») للحساب اللي بيتصل فيك ${esc(bot || '@CallMeBot_API8')} عشان يقدر يتصل. بعدها بيرن عادي.`;
const callsBusy = () => '📵 الاتصالات مش راضية ترن هلأ: خدمة CallMeBot المجانية مزحومة. بضل أحاول، بس انتبه لرسائل التذكير هون.';
const googleLogin = () => '⚠️ ما قدرت أعبّي الفورم لأنه حساب جوجل مش مسجّل دخول في كروم البوت على الجهاز. شغّل pc\\google-login.ps1 وسجل دخول. لحد ما تعمل هيك، الرابط العادي بيفتح على كروم وبطاقة البيانات بتضل توصلك.';

module.exports = {
  esc, trunc, fmtTime, duration, countPosts, gazaClock, nowSec,
  postMessage, welcome, downAlert, recovered, gapWarning, dailyReport,
  formCard, prefillMessage, reminder, alarmStopped, alarmTimeout, formClosed, googleLogin,
  callsNotAuthorized, callsNeedChat, callsBusy,
};

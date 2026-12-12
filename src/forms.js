'use strict';
// Google Forms: find registration links in posts, read the questions, answer the ones we know
// from the family data, and build a pre-filled link. The person reviews and presses Submit
// themselves: nothing is ever submitted by this program.

const fs = require('fs');
const { chromium } = require('playwright-core');
const { dmy, age, nameParts } = require('./family');

// ---------- links ----------

const FORM_LINK = /(?:https?:\/\/)?(?:forms\.gle\/[A-Za-z0-9_-]+|docs\.google\.com\/forms\/(?:u\/\d+\/)?d\/(?:e\/)?[A-Za-z0-9_-]+(?:\/[A-Za-z]*)?(?:\?[^\s<>"')\]]*)?)/gi;

function findFormLinks(post) {
  const text = [post.text, ...(post.links || []), post.shared && post.shared.text].filter(Boolean).join('\n');
  const out = new Set();
  for (const m of text.matchAll(FORM_LINK)) {
    const u = m[0].replace(/[.,;:!؟،)]+$/, '');
    out.add(/^https?:/i.test(u) ? u : `https://${u}`);
  }
  return [...out];
}

/** The same form written in different ways gives the same text (used for its key). */
function canonicalForm(url) {
  const gle = url.match(/forms\.gle\/([A-Za-z0-9_-]+)/i);
  if (gle) return `forms.gle/${gle[1]}`;
  const d = url.match(/docs\.google\.com\/forms\/(?:u\/\d+\/)?d\/(e\/)?([A-Za-z0-9_-]+)/i);
  return d ? `docs.google.com/forms/d/${d[1] ? 'e/' : ''}${d[2]}` : url;
}

/** forms.gle/x -> { id, viewUrl } of the published form. */
async function resolveForm(url) {
  let u = url;
  for (let i = 0; i < 4 && /forms\.gle\//i.test(u); i++) {
    const res = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(20000) });
    const loc = res.headers.get('location');
    if (!loc) break;
    u = new URL(loc, u).toString();
  }
  const m = u.match(/docs\.google\.com\/forms\/(?:u\/\d+\/)?d\/(e\/)?([A-Za-z0-9_-]+)/);
  if (!m) return null;
  const base = `https://docs.google.com/forms/d/${m[1] ? 'e/' : ''}${m[2]}`;
  return { id: m[2], published: !!m[1], viewUrl: `${base}/viewform`, base };
}

// ---------- reading a form ----------

const SKIP_TYPES = new Set([6, 8, 11, 12]); // title/description, section break, image, video

function parseFormHtml(html) {
  if (/closedform|no longer accepting responses|لم يعد يقبل الردود|لا يقبل الردود/i.test(html) && !/FB_PUBLIC_LOAD_DATA_/.test(html)) {
    return { closed: true };
  }
  const m = html.match(/FB_PUBLIC_LOAD_DATA_\s*=\s*(\[[\s\S]*?\]);\s*<\/script>/);
  if (!m) return null;
  let data;
  try { data = JSON.parse(m[1]); } catch (_) { return null; }
  const info = data[1] || [];
  const fields = [];
  for (const item of info[1] || []) {
    const [, title, desc, type, parts] = item;
    if (SKIP_TYPES.has(type) || !Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!Array.isArray(part) || part[0] == null) continue;
      const opts = Array.isArray(part[1]) ? part[1] : [];
      fields.push({
        entryId: String(part[0]),
        title: title || '',
        desc: desc || '',
        type,
        options: opts.map((o) => (Array.isArray(o) ? o[0] : null)).filter((o) => typeof o === 'string' && o.trim()),
        required: part[2] === 1 || part[2] === true,
        row: Array.isArray(part[3]) ? part[3][0] : null,
      });
    }
  }
  return { closed: false, title: info[8] || data[3] || '', description: info[0] || '', fields };
}

/**
 * Reads the form. Tries a plain request first (open forms); forms that need a Google sign-in are
 * opened with the bot's own signed-in browser profile (read-only).
 * @returns {{status: 'ok'|'closed'|'login_required'|'error', form?}}
 */
async function readForm(resolved, { profileDir, channel }) {
  try {
    const res = await fetch(resolved.viewUrl, { signal: AbortSignal.timeout(25000), headers: { 'Accept-Language': 'ar,en;q=0.8' } });
    if (res.ok) {
      const parsed = parseFormHtml(await res.text());
      if (parsed) return parsed.closed ? { status: 'closed' } : { status: 'ok', form: { ...parsed, ...resolved } };
    }
  } catch (_) { /* fall back to the browser */ }

  if (!profileDir || !fs.existsSync(profileDir)) return { status: 'login_required' };
  let context;
  try {
    context = await chromium.launchPersistentContext(profileDir, { channel, headless: true, locale: 'ar' });
    const page = context.pages()[0] || await context.newPage();
    await page.goto(resolved.viewUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const url = page.url();
    if (/accounts\.google\.com/.test(url)) return { status: 'login_required' };
    const parsed = parseFormHtml(await page.content());
    if (!parsed) return { status: /closedform/.test(url) ? 'closed' : 'error' };
    return parsed.closed ? { status: 'closed' } : { status: 'ok', form: { ...parsed, ...resolved } };
  } catch (_) {
    return { status: 'error' };
  } finally {
    if (context) await context.close().catch(() => {});
  }
}

// ---------- answering ----------

function norm(s) {
  return String(s || '')
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
const has = (q, words) => words.some((w) => ` ${q} `.includes(` ${w} `) || (w.length > 3 && q.includes(w)));

function detectRole(q) {
  if (has(q, ['زوجه', 'الزوجه', 'زوجتك', 'للزوجه', 'ربه الاسره', 'ربه المنزل'])) return 'wife';
  if (has(q, ['طفل', 'الطفل', 'اطفال', 'الاطفال', 'رضيع', 'مولود', 'الابن', 'الابناء'])) return 'child';
  return 'husband'; // the husband / head of family / applicant
}

function detectKind(q) {
  if (has(q, ['الحاله الاجتماعيه', 'الوضع الاجتماعي', 'الحاله الزوجيه', 'marital'])) return 'marital';
  if (has(q, ['استلم', 'استلمت', 'استلمتم', 'استفدت', 'استفاد', 'حصلت', 'تلقيت', 'سبق', 'سابقا', 'سابق'])) return 'received';
  if (has(q, ['هويه', 'الهويه', 'هويته', 'هويتك', 'الرقم الوطني', 'id', 'identity'])) return 'id';
  if (has(q, ['ميلاد', 'الميلاد', 'مواليد', 'الولاده', 'birth'])) return 'dob';
  if (has(q, ['العمر', 'عمر', 'عمرك', 'age'])) return 'age';
  if (has(q, ['جوال', 'الجوال', 'هاتف', 'الهاتف', 'موبايل', 'واتس', 'واتساب', 'تواصل', 'التواصل', 'الاتصال', 'phone', 'mobile', 'whatsapp'])) return 'phone';
  if (has(q, ['بريد', 'البريد', 'ايميل', 'الايميل', 'email', 'gmail'])) return 'email';
  if (has(q, ['عدد افراد', 'عدد الافراد', 'افراد الاسره', 'افراد العائله'])) return 'familySize';
  if (has(q, ['الاسم الاول', 'اسمك الاول', 'first name'])) return 'firstName';
  if (has(q, ['اسم الجد', 'grandfather'])) return 'grandName';
  if (has(q, ['اسم العائله', 'اسم العيله', 'اللقب', 'family name', 'last name'])) return 'familyName';
  if (has(q, ['محافظه', 'المحافظه', 'منطقه', 'المنطقه', 'مكان السكن', 'السكن', 'العنوان', 'الاقامه', 'التواجد', 'التوزيع', 'نقطه', 'المدينه', 'governorate', 'area'])) return 'area';
  if (has(q, ['اسم', 'الاسم', 'name'])) return 'name';
  return null;
}

// Governorates and the names forms use for them. "غزة" must never match "شمال غزة".
const AREAS = {
  'غزه': { any: ['غزه', 'gaza'], not: ['شمال', 'north', 'جنوب', 'south', 'قطاع غزه كامل'] },
  'دير البلح': { any: ['دير البلح', 'الوسطي', 'الوسطه', 'المحافظه الوسطي', 'deir', 'middle', 'central'], not: [] },
  'خانيونس': { any: ['خانيونس', 'خان يونس', 'khan', 'younis', 'yunis'], not: [] },
  'رفح': { any: ['رفح', 'rafah'], not: [] },
  'شمال غزه': { any: ['شمال غزه', 'north gaza', 'جباليا', 'بيت لاهيا', 'بيت حانون'], not: [] },
};

function areaRule(area) {
  const n = norm(area);
  return AREAS[n] || Object.values(AREAS).find((r) => r.any.includes(n)) || { any: [n], not: [] };
}

function chooseArea(options, areas) {
  const found = [];
  for (const area of areas) {
    const rule = areaRule(area);
    const opt = options.find((o) => { const no = norm(o); return rule.any.some((a) => no.includes(a)) && !rule.not.some((x) => no.includes(x)); });
    if (opt && !found.some((f) => f.option === opt)) found.push({ area, option: opt });
  }
  return found;
}

/** The option that holds a number: "7", "5-7", "من 5 الى 8", "7 فأكثر", "أكثر من 6", "+6". */
function chooseCount(options, n) {
  if (!Number.isFinite(n)) return null;
  const nums = (o) => (norm(o).match(/\d+/g) || []).map(Number);
  const exact = options.find((o) => { const x = nums(o); return x.length === 1 && x[0] === n && !/اكثر|فوق|اقل|\+|more|less/i.test(norm(o) + o); });
  if (exact) return exact;
  return options.find((o) => {
    const x = nums(o);
    const t = norm(o);
    if (x.length >= 2) return n >= Math.min(x[0], x[1]) && n <= Math.max(x[0], x[1]);
    if (x.length !== 1) return false;
    if (/اكثر من|more than/.test(t)) return n > x[0];
    if (/فاكثر|فما فوق|او اكثر|or more/.test(t) || /\+/.test(o)) return n >= x[0];
    if (/اقل من|less than/.test(t)) return n < x[0];
    return false;
  }) || null;
}

const chooseNo = (options) => options.find((o) => /^(لا|no)$/.test(norm(o))) || options.find((o) => /^(لا|no)\b/.test(norm(o)));

const ROLE_AR = { husband: 'الزوج', wife: 'الزوجة' };
const KIND_AR = { name: 'اسم', id: 'هوية', dob: 'ميلاد', age: 'عمر', firstName: 'الاسم الأول', grandName: 'اسم الجد', familyName: 'اسم العائلة' };

/**
 * Answers every question we know. Unknown or ambiguous questions are left empty and listed.
 * @returns {{answers: {entryId: string, value: string}[], filled: string[], missing: {title, required, options}[], areaNote: string|null}}
 */
function answerForm(form, fam, nowMs = Date.now()) {
  const answers = [];
  const filled = [];
  const missing = [];
  const notes = new Set();
  let areaNote = null;
  const choice = (f) => f.type === 2 || f.type === 3 || f.type === 4;

  for (const f of form.fields) {
    const q = norm(`${f.title} ${f.row || ''}`);
    const role = detectRole(q);
    const kind = detectKind(q);
    const p = role === 'child' ? null : fam[role];
    let value = null;
    let label = null;

    if (kind === 'marital') {
      if (fam.maritalStatus) {
        const want = norm(fam.maritalStatus); // "متزوج" also matches "متزوج/ة" and "متزوجة"
        value = choice(f)
          ? f.options.find((o) => norm(o) === want) || f.options.find((o) => norm(o).startsWith(want))
            || (want === 'متزوج' ? f.options.find((o) => /^married/.test(norm(o))) : null)
          : fam.maritalStatus;
        if (value) label = `الحالة الاجتماعية: ${value}`;
      }
    } else if (kind === 'received') {
      const want = fam.receivedBefore || 'لا';
      value = choice(f) ? (norm(want) === 'لا' ? chooseNo(f.options) : f.options.find((o) => norm(o) === norm(want))) : want;
      label = `استلمت سابقاً: ${value || want}`;
    } else if (kind === 'area') {
      if (choice(f)) {
        const found = chooseArea(f.options, fam.areas);
        if (found.length) {
          value = found[0].option;
          label = `المنطقة: ${value}`;
          if (found.length > 1) areaNote = `اخترت «${found[0].option}». موجود كمان: ${found.slice(1).map((x) => `«${x.option}»`).join('، ')}`;
        }
      } else if (has(q, ['محافظه', 'المحافظه']) && fam.areas.length) {
        value = fam.areas[0];
        label = `المحافظة: ${value}`;
      }
    } else if (!choice(f) && p) {
      const parts = nameParts(p.name);
      if (kind === 'id') value = p.id;
      else if (kind === 'dob' && p.dob) value = f.type === 9 ? p.dob : dmy(p.dob);
      else if (kind === 'age' && p.dob) value = String(age(p.dob, nowMs));
      else if (kind === 'name') {
        value = p.name;
        if (parts.length < 4 && has(q, ['رباعي', 'الرباعي', 'رباعيا'])) notes.add(`اسم ${ROLE_AR[role]} مش رباعي، زيد اسم الجد بإيدك`);
      }
      else if (kind === 'firstName') value = parts[0];
      else if (kind === 'grandName' && parts.length >= 4) value = parts[2];
      else if (kind === 'familyName' && parts.length >= 2) value = parts[parts.length - 1];
      // A question about the wife's own phone is left to the family: the number on file is the husband's.
      else if (kind === 'phone') value = role === 'wife' ? p.phone : (p.phone || fam.phone);
      else if (kind === 'email') value = fam.email;
      else if (kind === 'familySize') value = fam.familySize;
      if (value && KIND_AR[kind]) label = `${KIND_AR[kind]} ${ROLE_AR[role]}`;
      else if (value) label = { phone: 'الجوال', email: 'الإيميل', familySize: 'عدد الأفراد' }[kind];
    } else if (!choice(f) && !p && ['phone', 'email', 'familySize'].includes(kind)) {
      value = fam[kind];
      if (value) label = { phone: 'الجوال', email: 'الإيميل', familySize: 'عدد الأفراد' }[kind];
    } else if (choice(f) && kind === 'familySize' && fam.familySize) {
      value = chooseCount(f.options, Number(fam.familySize));
      if (value) label = `عدد الأفراد: ${value}`;
    }

    if (value) {
      answers.push({ entryId: f.entryId, value: String(value) });
      filled.push(label || f.title);
    } else {
      missing.push({ title: f.title || f.row || '(سؤال بدون عنوان)', required: f.required, options: choice(f) ? f.options.slice(0, 8) : [] });
    }
  }
  return { answers, filled, missing, areaNote, notes: [...notes] };
}

function prefillUrl(form, answers) {
  const qs = answers.map((a) => `entry.${a.entryId}=${encodeURIComponent(a.value)}`).join('&');
  return `${form.base || `https://docs.google.com/forms/d/e/${form.id}`}/viewform?usp=pp_url${qs ? `&${qs}` : ''}`;
}

module.exports = {
  findFormLinks, canonicalForm, resolveForm, parseFormHtml, readForm, answerForm, prefillUrl,
  norm, chooseArea, chooseCount, detectKind, detectRole,
};

'use strict';
// The families' registration data. Comes from the FAMILY_DATA secret (GitHub) or the DPAPI config (PC):
// one family as a JSON object, or several as a JSON array (each gets its own card section, its own
// pre-filled form and its own Chrome tab). Never logged, never written to the repo.

function normDate(s) {
  if (!s) return null;
  const t = String(s).trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/); // day/month/year, as written in Gaza
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

function person(p) {
  if (!p || !p.name) return null;
  return {
    name: String(p.name).trim().replace(/\s+/g, ' '),
    id: p.id ? String(p.id).replace(/\D/g, '') : null,
    dob: normDate(p.dob),
    phone: p.phone ? String(p.phone).replace(/[^\d+]/g, '') : null,
  };
}

function oneFamily(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const husband = person(raw.husband);
  const wife = person(raw.wife);
  if (!husband && !wife) return null;
  const head = husband || wife;
  return {
    label: raw.label ? String(raw.label) : `عائلة ${nameParts(head.name)[0]}`,
    husband,
    wife,
    areas: Array.isArray(raw.areas) ? raw.areas.map(String) : [],
    receivedBefore: raw.receivedBefore || 'لا',
    maritalStatus: raw.maritalStatus || (husband && wife ? 'متزوج' : null),
    phone: raw.phone ? String(raw.phone).replace(/[^\d+]/g, '') : null,
    email: raw.email || null,
    familySize: raw.familySize ? String(raw.familySize) : null,
    chromeProfile: raw.chromeProfile ? String(raw.chromeProfile) : null, // PC: its own Chrome profile, if any
  };
}

/** Every family in FAMILY_DATA (an object, or an array of them). */
function loadFamilies(json) {
  if (!json) return [];
  let raw;
  try { raw = typeof json === 'string' ? JSON.parse(json) : json; } catch (_) { return []; }
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.families) ? raw.families : [raw];
  return list.map(oneFamily).filter(Boolean);
}

/** The first family (older callers). */
const loadFamily = (json) => loadFamilies(json)[0] || null;

/**
 * Splits a full name into its parts, keeping compound names together:
 * "سعاد عبد الرحمن ناصر" -> [سعاد, عبد الرحمن, ناصر], "نور الدين" and "جاد الله" stay one part.
 */
function nameParts(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const next = words[i + 1];
    if (next && /^(عبد|ابو|أبو)$/.test(w)) { out.push(`${w} ${next}`); i++; continue; }
    if (out.length && /^(الدين|الله)$/.test(w)) { out[out.length - 1] += ` ${w}`; continue; }
    out.push(w);
  }
  return out;
}

/** Palestinian ID numbers: 9 digits with a check digit (weights 1,2,1,2...; digit sum divisible by 10). */
function idValid(id) {
  const d = String(id || '');
  if (!/^\d{9}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) { const x = Number(d[i]) * (i % 2 ? 2 : 1); sum += x > 9 ? x - 9 : x; }
  return sum % 10 === 0;
}

const dmy = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : null);

function age(iso, nowMs = Date.now()) {
  const d = new Date(`${iso}T00:00:00Z`);
  const n = new Date(nowMs);
  let a = n.getUTCFullYear() - d.getUTCFullYear();
  if (n.getUTCMonth() < d.getUTCMonth() || (n.getUTCMonth() === d.getUTCMonth() && n.getUTCDate() < d.getUTCDate())) a--;
  return a;
}

module.exports = { loadFamily, loadFamilies, normDate, nameParts, dmy, age, idValid };

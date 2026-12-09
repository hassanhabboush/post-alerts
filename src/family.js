'use strict';
// The family's registration data. Comes from the FAMILY_DATA secret (GitHub) or the DPAPI config (PC).
// Never logged, never written to the repo.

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

function loadFamily(json) {
  if (!json) return null;
  let raw;
  try { raw = typeof json === 'string' ? JSON.parse(json) : json; } catch (_) { return null; }
  return {
    husband: person(raw.husband),
    wife: person(raw.wife),
    areas: Array.isArray(raw.areas) ? raw.areas.map(String) : [],
    receivedBefore: raw.receivedBefore || 'لا',
    phone: raw.phone ? String(raw.phone).replace(/[^\d+]/g, '') : null,
    email: raw.email || null,
    familySize: raw.familySize ? String(raw.familySize) : null,
  };
}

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

const dmy = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : null);

function age(iso, nowMs = Date.now()) {
  const d = new Date(`${iso}T00:00:00Z`);
  const n = new Date(nowMs);
  let a = n.getUTCFullYear() - d.getUTCFullYear();
  if (n.getUTCMonth() < d.getUTCMonth() || (n.getUTCMonth() === d.getUTCMonth() && n.getUTCDate() < d.getUTCDate())) a--;
  return a;
}

module.exports = { loadFamily, normDate, nameParts, dmy, age };

'use strict';
// Persistent memory of the monitor. Committed to the repo after each run that changes it.
// Post IDs are stored hashed, so the public repo does not reveal which profile is followed.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEEP_DAYS = 21;
const KEEP_MAX = 1500;

function empty() {
  return {
    version: 1,
    startedAt: null,   // unix seconds: posts older than this are never announced
    newestTime: 0,     // unix seconds of the newest post handled so far
    posts: {},         // hash(post_id) -> { t: post time, h: text hash, s: sent at }
    failingSince: null,
    failReason: null,
    downAlertSent: false,
    gapAlertAt: 0,
    lastReportDate: null,
  };
}

function load(file) {
  try {
    return Object.assign(empty(), JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (_) {
    return empty();
  }
}

function save(file, state) {
  prune(state);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 1)}\n`);
  fs.renameSync(tmp, file);
}

function prune(state) {
  const cutoff = Date.now() / 1000 - KEEP_DAYS * 86400;
  let entries = Object.entries(state.posts).filter(([, v]) => (v.t || v.s || 0) >= cutoff);
  if (entries.length > KEEP_MAX) {
    entries = entries.sort((a, b) => (b[1].t || 0) - (a[1].t || 0)).slice(0, KEEP_MAX);
  }
  state.posts = Object.fromEntries(entries);
}

const key = (id) => crypto.createHash('sha256').update(`post:${id}`).digest('hex').slice(0, 20);
const textHash = (text) => crypto.createHash('sha256')
  .update(String(text || '').replace(/\s+/g, ' ').trim())
  .digest('hex').slice(0, 16);

module.exports = { load, save, key, textHash };

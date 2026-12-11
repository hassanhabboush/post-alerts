'use strict';
// Shared memory of all runners (this PC and GitHub), kept in state/state.json in the repo.
//
// Every write is a compare-and-swap: it only succeeds if nobody else wrote in between.
// GitHub's Contents API gives this for free (PUT with the previous file sha -> 409 if it changed).
// On conflict we re-read and re-apply the change, so two runners can never overwrite each
// other or announce the same post twice.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEEP_DAYS = 21;
const KEEP_MAX = 1500;
const FORM_KEEP_DAYS = 7;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

class ConflictError extends Error {
  constructor() { super('state changed by another runner'); }
}

function empty() {
  return {
    version: 2,
    startedAt: null,    // unix s: posts older than this are never announced
    verifiedUpTo: 0,    // unix s: a full-view runner confirmed no post is missing up to here
    posts: {},          // key(post_id) -> { t, h, s?: sentAt, q?: 1 (quiet, pre-start), c?: claimedAt, by?: runId }
    runners: {},        // runner -> { failingSince, failReason, downAlertSent }
    gapAlertAt: 0,
    lastReportDate: null,
    formsSince: 0,      // unix s: registration links seen before this are not alarmed
    forms: {},          // formKey -> see alarm.js
    alarm: {},          // { last: last call, disp: loop dispatched, login: login warning sent }
  };
}

function normalize(raw) {
  const s = Object.assign(empty(), raw || {});
  if (!s.verifiedUpTo) s.verifiedUpTo = 0;
  for (const old of ['newestTime', 'failingSince', 'failReason', 'downAlertSent']) delete s[old]; // v1 fields
  s.version = 2;
  return s;
}

function prune(state) {
  const cutoff = Date.now() / 1000 - KEEP_DAYS * 86400;
  let entries = Object.entries(state.posts).filter(([, v]) => (v.t || v.s || 0) >= cutoff);
  if (entries.length > KEEP_MAX) entries = entries.sort((a, b) => (b[1].t || 0) - (a[1].t || 0)).slice(0, KEEP_MAX);
  state.posts = Object.fromEntries(entries);
  const formCutoff = Date.now() / 1000 - FORM_KEEP_DAYS * 86400;
  state.forms = Object.fromEntries(Object.entries(state.forms || {}).filter(([, v]) => (v.t || 0) >= formCutoff));
}

const serialize = (state) => { prune(state); return `${JSON.stringify(state, null, 1)}\n`; };

// ---------- stores ----------

/** Local file. Used for tests and dry runs. */
class FileStore {
  constructor(file) { this.file = file; }

  async load() {
    let text = '';
    try { text = fs.readFileSync(this.file, 'utf8'); } catch (_) { /* first run */ }
    return { state: normalize(text ? JSON.parse(text) : null), version: text ? sha(text) : null };
  }

  async save(state, version) {
    let current = null;
    try { current = sha(fs.readFileSync(this.file, 'utf8')); } catch (_) { /* none */ }
    if (current !== version) throw new ConflictError();
    const text = serialize(state);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(`${this.file}.tmp`, text);
    fs.renameSync(`${this.file}.tmp`, this.file);
    return sha(text);
  }
}

/** A file in a GitHub repo, through the official REST API (Contents API). */
class GitHubStore {
  constructor({ repo, token, file = 'state/state.json', branch = 'main', runner = 'runner', committer = null }) {
    if (!repo || !token) throw new Error('GitHubStore needs repo and token');
    Object.assign(this, { repo, token, file, branch, runner, committer });
  }

  /** @returns {Promise<{status: number, ok: boolean, data: any}>} the body is read inside the retry loop too */
  async request(method, body) {
    const url = `https://api.github.com/repos/${this.repo}/contents/${this.file}${method === 'GET' ? `?ref=${encodeURIComponent(this.branch)}` : ''}`;
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'post-alerts',
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(25000),
        });
        if (res.status >= 500 && attempt < 4) { await sleep(1500 * attempt); continue; }
        const text = await res.text(); // a slow connection can fail here as well: retried below
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (_) { /* not JSON */ }
        return { status: res.status, ok: res.ok, data };
      } catch (e) {
        if (attempt >= 4) throw new Error(`GitHub API unreachable (${e.name})`);
        await sleep(1500 * attempt);
      }
    }
  }

  async load() {
    const res = await this.request('GET');
    if (res.status === 404) return { state: normalize(null), version: null };
    if (!res.ok || !res.data) throw new Error(`state read failed: HTTP ${res.status}`);
    const j = res.data;
    return { state: normalize(JSON.parse(Buffer.from(j.content, 'base64').toString('utf8'))), version: j.sha };
  }

  async save(state, version) {
    const res = await this.request('PUT', {
      message: `Update state (${this.runner})`,
      content: Buffer.from(serialize(state), 'utf8').toString('base64'),
      branch: this.branch,
      ...(version ? { sha: version } : {}),
      ...(this.committer ? { committer: this.committer } : {}),
    });
    // 409: file changed since we read it. 422 without sha: someone created it first.
    if (res.status === 409 || (res.status === 422 && !version)) throw new ConflictError();
    if (!res.ok || !res.data) throw new Error(`state write failed: HTTP ${res.status}`);
    return res.data.content.sha;
  }
}

/**
 * Read-modify-write with compare-and-swap. `mutate(state)` must return true if it changed
 * something; it may run several times (always on the freshest state), so it must only
 * depend on the state it is given.
 */
async function update(store, mutate, attempts = 8) {
  for (let i = 1; ; i++) {
    const { state, version } = await store.load();
    if (!mutate(state)) return { state, changed: false };
    try {
      await store.save(state, version);
      return { state, changed: true };
    } catch (e) {
      if (!(e instanceof ConflictError) || i >= attempts) throw e;
      await sleep(150 + Math.random() * 600 * i);
    }
  }
}

const key = (id) => sha(`post:${id}`).slice(0, 20);
const textHash = (text) => sha(String(text || '').replace(/\s+/g, ' ').trim()).slice(0, 16);

module.exports = { FileStore, GitHubStore, ConflictError, update, key, textHash, empty, normalize, serialize };

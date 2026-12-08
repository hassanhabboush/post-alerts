'use strict';
// Reads the public timeline of a Facebook profile exactly as a logged-out visitor sees it.
// No Facebook account is used. Posts are read from the JSON that Facebook sends to the page
// (not from the visual layout), which is far more stable than scraping HTML classes.

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

// Browser identity for the light check: the current stable Chrome, derived from the Chromium
// build bundled with the installed Playwright release (stable = that build's major - 1).
const CHROME_MAJOR = (() => {
  try {
    const dir = path.dirname(require.resolve('playwright-core/package.json'));
    const b = JSON.parse(fs.readFileSync(path.join(dir, 'browsers.json'), 'utf8')).browsers.find((x) => x.name === 'chromium');
    return Math.max(120, parseInt(b.browserVersion, 10) - 1);
  } catch (_) {
    return 158;
  }
})();

const SKIP_KEYS = new Set(['feedback', 'attached_story']); // comments live under "feedback"
const FB_HOST = /(^|\.)(facebook\.com|fb\.com|fb\.me|fbcdn\.net|fbsbx\.com|instagram\.com|cdninstagram\.com|messenger\.com|whatsapp\.com|meta\.com)$/i;

// ---------- JSON helpers ----------

function* jsonChunks(text) {
  // GraphQL responses: one JSON object per line.
  for (let line of text.split('\n')) {
    line = line.trim();
    if (line.startsWith('for (;;);')) line = line.slice(9);
    if (line.startsWith('{')) {
      try { yield JSON.parse(line); } catch (_) { /* not JSON */ }
    }
  }
  // HTML documents: data is embedded in <script type="application/json"> blocks.
  const re = /<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(text))) {
    try { yield JSON.parse(m[1]); } catch (_) { /* not JSON */ }
  }
}

function walk(node, visit, skip) {
  if (!node || typeof node !== 'object') return;
  if (visit(node) === false) return;
  if (Array.isArray(node)) {
    for (const v of node) walk(v, visit, skip);
    return;
  }
  for (const k of Object.keys(node)) {
    if (skip && skip.has(k)) continue;
    walk(node[k], visit, skip);
  }
}

function realUrl(u) {
  if (typeof u !== 'string' || !/^https?:\/\//i.test(u)) return null;
  try {
    const url = new URL(u);
    // Facebook wraps outgoing links: l.facebook.com/l.php?u=<real link>
    if (/^l[m]?\.facebook\.com$/i.test(url.hostname) && url.searchParams.get('u')) {
      return realUrl(url.searchParams.get('u'));
    }
    if (FB_HOST.test(url.hostname)) return null;
    for (const p of [...url.searchParams.keys()]) if (/^fbclid$/i.test(p)) url.searchParams.delete(p);
    return url.toString();
  } catch (_) {
    return null;
  }
}

// ---------- Story parsing ----------

function parseStory(story) {
  const cs = story.comet_sections;
  const direct = cs && cs.content && cs.content.story && cs.content.story.message;
  let message = direct && typeof direct.text === 'string' ? direct : null;
  let time = typeof story.creation_time === 'number' ? story.creation_time : null;
  let url = typeof story.permalink_url === 'string' ? story.permalink_url : null;
  const links = new Set();
  const photos = new Map();
  let hasVideo = false;

  walk(story, (o) => {
    if (!message && o.message && typeof o.message.text === 'string') message = o.message;
    if (time === null && typeof o.creation_time === 'number') time = o.creation_time;
    if (!url && typeof o.wwwURL === 'string') url = o.wwwURL;
    if (o.__typename === 'Photo' && o.id) {
      const uri = (o.photo_image && o.photo_image.uri) || (o.image && o.image.uri) || (o.viewer_image && o.viewer_image.uri);
      if (uri && !photos.has(o.id)) photos.set(o.id, uri);
    }
    if (o.__typename === 'Video') hasVideo = true;
    for (const k of ['external_url', 'url']) {
      const real = realUrl(o[k]);
      if (real) links.add(real);
    }
  }, SKIP_KEYS);

  if (message && Array.isArray(message.ranges)) {
    for (const r of message.ranges) {
      const e = r && r.entity;
      if (!e) continue;
      const real = realUrl(e.external_url) || realUrl(e.url);
      if (real) links.add(real);
    }
  }

  let shared = null;
  if (story.attached_story && typeof story.attached_story === 'object') {
    const a = story.attached_story;
    let aMsg = null;
    walk(a, (o) => {
      if (!aMsg && o.message && typeof o.message.text === 'string') aMsg = o.message.text;
    }, SKIP_KEYS);
    shared = {
      author: (a.actors && a.actors[0] && a.actors[0].name) || null,
      text: aMsg || '',
      url: a.permalink_url || null,
    };
  }

  const text = message ? message.text : '';
  return {
    id: String(story.post_id),
    time,
    url: url || `https://www.facebook.com/${story.post_id}`,
    author: (story.actors && story.actors[0] && story.actors[0].name) || null,
    text,
    // Telegram turns links inside the text into clickable links by itself,
    // so only keep links that are not already written in the text.
    links: [...links].filter((l) => !text.includes(l) && !text.includes(l.replace(/^https?:\/\//, ''))).slice(0, 10),
    photos: [...photos.values()].slice(0, 10),
    hasVideo,
    shared,
  };
}

function ingest(text, into) {
  for (const root of jsonChunks(text)) {
    walk(root, (o) => {
      if (o.__typename === 'Story' && o.post_id) {
        const id = String(o.post_id);
        if (!into.has(id)) {
          try { into.set(id, parseStory(o)); } catch (_) { /* skip malformed story */ }
        }
        return false; // do not descend: nested stories are shares inside this post
      }
      return true;
    });
  }
}

// ---------- Light check: one HTTP request, no browser (~190 KB) ----------

/** Newest post(s) that Facebook embeds in the profile page itself. */
async function fetchNewest(profileUrl, { timeoutMs = 30000 } = {}) {
  const started = Date.now();
  const platform = process.platform === 'win32' ? '"Windows"' : '"Linux"';
  const os = process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : 'X11; Linux x86_64';
  let res;
  let html;
  try {
    res = await fetch(profileUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'User-Agent': `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1',
        'sec-ch-ua': `"Chromium";v="${CHROME_MAJOR}", "Google Chrome";v="${CHROME_MAJOR}", "Not A(Brand";v="24"`,
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': platform,
      },
    });
    html = await res.text();
  } catch (e) {
    return { posts: [], reason: 'network', ms: Date.now() - started };
  }
  const posts = new Map();
  ingest(html, posts);
  let reason = null;
  if (!posts.size) reason = /\/login|checkpoint/i.test(res.url) ? 'login_wall' : res.status !== 200 ? `http_${res.status}` : 'no_posts';
  return { posts: [...posts.values()], reason, ms: Date.now() - started };
}

// ---------- Full view: real browser, scrolls the timeline ----------

async function dismissDialogs(page) {
  const selectors = [
    'div[role="dialog"] [aria-label="Close"]',
    '[aria-label="Close"]',
    'div[role="dialog"] [aria-label="Decline optional cookies"]',
    'div[role="dialog"] [aria-label="Allow all cookies"]',
  ];
  for (const sel of selectors) {
    const el = page.locator(sel).first();
    try {
      if (await el.isVisible({ timeout: 300 })) await el.click({ timeout: 1500 });
    } catch (_) { /* nothing to close */ }
  }
}

/**
 * @param {object} opts
 * @param {string} opts.profileUrl
 * @param {string} opts.channel       'chrome' on GitHub, 'msedge' on Windows
 * @param {(posts: Map) => boolean} opts.enough  true once enough history is loaded
 * @param {string} [opts.profileDir]  persistent browser profile: caches Facebook's scripts between runs (less data)
 * @param {number} opts.maxScrolls
 * @param {number} opts.timeBudgetMs
 * @returns {{posts: object[], reached: boolean, scrolls: number, reason: string|null, ms: number}}
 */
async function fetchTimeline({ profileUrl, channel, enough, profileDir = null, maxScrolls = 25, timeBudgetMs = 210000 }) {
  const started = Date.now();
  const os = process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : 'X11; Linux x86_64';
  const launch = {
    channel,
    headless: true,
    args: ['--disable-blink-features=AutomationControlled', '--lang=en-US'],
  };
  const ctxOpts = {
    locale: 'en-US',
    viewport: { width: 1280, height: 2000 },
    // Present as regular Chrome (the default headless identity says "HeadlessChrome").
    userAgent: `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`,
  };
  const posts = new Map();
  let scrolls = 0;
  let reason = null;
  let reached = false;
  let browser = null;
  let context = null;
  const stats = { gql: 0, limited: 0 }; // timeline requests / refused by Facebook's rate limit
  try {
    if (profileDir) {
      fs.mkdirSync(profileDir, { recursive: true });
      context = await chromium.launchPersistentContext(profileDir, { ...launch, ...ctxOpts });
    } else {
      browser = await chromium.launch(launch);
      context = await browser.newContext(ctxOpts);
    }
    // Images, video and fonts are not needed to read posts: skip them to save time and data.
    await context.route('**/*', (route) => {
      const t = route.request().resourceType();
      return t === 'image' || t === 'media' || t === 'font' ? route.abort() : route.continue();
    });
    const page = context.pages()[0] || await context.newPage();

    const pending = [];
    page.on('response', (res) => {
      const type = res.request().resourceType();
      const isGql = res.url().includes('/api/graphql');
      if (type !== 'document' && !isGql) return;
      pending.push(res.text().then((t) => {
        if (isGql) {
          stats.gql++;
          if (/"code"\s*:\s*1675004|Rate limit exceeded/.test(t.slice(0, 4000))) stats.limited++;
        }
        ingest(t, posts);
      }).catch(() => {}));
    });
    const settle = async () => { while (pending.length) await Promise.all(pending.splice(0)); };

    await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3500);
    await dismissDialogs(page);
    await settle();

    let idle = 0;
    while (scrolls < maxScrolls && Date.now() - started < timeBudgetMs) {
      if (posts.size > 0 && enough(posts)) { reached = true; break; }
      const before = posts.size;
      scrolls++;
      await page.mouse.wheel(0, 3500).catch(() => {});
      await page.evaluate(() => window.scrollBy(0, 3500)).catch(() => {});
      await page.waitForTimeout(2500);
      await dismissDialogs(page);
      await settle();
      if (posts.size === before) {
        if (++idle >= 3) break;
      } else {
        idle = 0;
      }
    }

    if (!reached && posts.size > 0 && enough(posts)) reached = true;
    if (!reached && stats.gql > 0 && stats.limited === stats.gql) reason = 'rate_limited';
    if (posts.size === 0) {
      const u = page.url();
      const loginWall = /\/login|checkpoint/i.test(u) ||
        (await page.locator('input[name="pass"]').count().catch(() => 0)) > 0;
      reason = loginWall ? 'login_wall' : 'no_posts';
    }
  } catch (e) {
    reason = /timeout/i.test(e.message) ? 'timeout' : 'browser_error';
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
  return { posts: [...posts.values()], reached, scrolls, reason, ms: Date.now() - started, ...stats };
}

module.exports = { fetchNewest, fetchTimeline, parseStory, ingest, realUrl, CHROME_MAJOR };

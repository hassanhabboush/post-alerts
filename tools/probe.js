'use strict';
// Temporary diagnostic: how much of the timeline does a logged-out visitor get from this machine?
// Prints counts only (no post content).
const fs = require('fs');
const { chromium, devices } = require('playwright-core');
const { ingest } = require('../src/facebook');

const URL_ = process.env.PROFILE_URL;
const channel = process.env.BROWSER_CHANNEL || 'chrome';
fs.mkdirSync('probe-out', { recursive: true });

async function variant(name, ctxOpts, url, how, proxy) {
  const browser = await chromium.launch({
    channel, headless: true, args: ['--disable-blink-features=AutomationControlled'],
    ...(proxy ? { proxy: { server: proxy } } : {}),
  });
  const out = { name, posts: 0, gql: 0, gqlErrors: 0, firstError: null, statuses: {}, finalUrl: '', title: '', dialogs: 0, articles: 0, loginInputs: 0 };
  try {
    const ctx = await browser.newContext(ctxOpts);
    const page = await ctx.newPage();
    const posts = new Map();
    const pending = [];
    page.on('response', (res) => {
      const u = res.url();
      const t = res.request().resourceType();
      if (u.includes('/api/graphql') || t === 'document') {
        if (u.includes('/api/graphql')) { out.gql++; out.statuses[res.status()] = (out.statuses[res.status()] || 0) + 1; }
        pending.push(res.text().then((txt) => {
          if (u.includes('/api/graphql') && /"errors"\s*:/.test(txt.slice(0, 3000))) {
            out.gqlErrors++;
            if (!out.firstError) {
              const m = txt.match(/"errors"\s*:\s*\[\s*\{[^]*?"message"\s*:\s*"([^"]{0,160})"[^]*?(?:"code"\s*:\s*(\d+))?/);
              const s = txt.match(/"severity"\s*:\s*"(\w+)"/);
              const c = txt.match(/"code"\s*:\s*(\d+)/);
              out.firstError = `${m ? m[1] : txt.slice(0, 160)} | code=${c ? c[1] : '-'} | severity=${s ? s[1] : '-'}`;
            }
          }
          ingest(txt, posts);
        }).catch(() => {}));
      }
    });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(5000);
    await how(page);
    await Promise.all(pending);
    out.posts = posts.size;
    out.finalUrl = page.url().replace(/facebook\.com\/[^?#]*/, 'facebook.com/<path>');
    out.title = (await page.title()).replace(/[^\x20-\x7E]/g, '?').slice(0, 40).replace(/[A-Z][a-z]+ [A-Z][a-z]+/, '<name>');
    out.dialogs = await page.locator('div[role="dialog"]').count();
    out.articles = await page.locator('[role="article"]').count();
    out.loginInputs = await page.locator('input[name="pass"]').count();
    await page.screenshot({ path: `probe-out/${name}.png`, fullPage: false });
  } catch (e) {
    out.error = e.message.split('\n')[0].slice(0, 120);
  } finally {
    await browser.close();
  }
  console.log(JSON.stringify(out));
}

const scroll = (n, wait) => async (page) => {
  for (let i = 0; i < n; i++) {
    for (const sel of ['div[role="dialog"] [aria-label="Close"]', '[aria-label="Close"]']) {
      const el = page.locator(sel).first();
      if (await el.isVisible({ timeout: 300 }).catch(() => false)) await el.click({ timeout: 1500 }).catch(() => {});
    }
    await page.mouse.wheel(0, 3000).catch(() => {});
    await page.evaluate(() => window.scrollBy(0, 3000)).catch(() => {});
    await page.waitForTimeout(wait);
  }
};

(async () => {
  const ver = (await (await chromium.launch({ channel, headless: true })).version());
  const ua = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver.split('.')[0]}.0.0.0 Safari/537.36`;
  const desk = { userAgent: ua, locale: 'en-US', viewport: { width: 1280, height: 2000 } };
  await variant('A_direct', desk, URL_, scroll(5, 3000));
  if (process.env.WARP_PROXY) {
    await variant('E_warp', desk, URL_, scroll(6, 3000), process.env.WARP_PROXY);
    await variant('F_warp_slow', desk, URL_, scroll(8, 4500), process.env.WARP_PROXY);
  }
  process.exit(0);
})();

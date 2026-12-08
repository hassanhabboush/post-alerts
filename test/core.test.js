'use strict';
// Run with: npm test   (Node's built-in test runner, no extra libraries)
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseStory, ingest, realUrl } = require('../src/facebook');
const store = require('../src/state');
const { postMessage, duration } = require('../src/monitor');

// Synthetic post shaped like Facebook's timeline JSON (no real data in the repo).
const story = (over = {}) => ({
  __typename: 'Story',
  post_id: '111',
  creation_time: 1700000000,
  permalink_url: 'https://www.facebook.com/someone/posts/pfbid0abc',
  actors: [{ name: 'Someone', id: '1' }],
  comet_sections: {
    content: { story: { message: { text: 'رابط التسجيل https://forms.gle/abc', ranges: [] } } },
    feedback: { story: { comments: [{ url: 'https://spam-in-comments.example/' }] } },
  },
  attachments: [{
    styles: { attachment: { media: { __typename: 'Photo', id: 'p1', photo_image: { uri: 'https://scontent.example/p1.jpg' } } } },
    media: { __typename: 'Photo', id: 'p1' },
  }],
  ...over,
});

test('reads id, time, link, author, text and photos of a post', () => {
  const p = parseStory(story());
  assert.equal(p.id, '111');
  assert.equal(p.time, 1700000000);
  assert.equal(p.url, 'https://www.facebook.com/someone/posts/pfbid0abc');
  assert.equal(p.author, 'Someone');
  assert.equal(p.text, 'رابط التسجيل https://forms.gle/abc');
  assert.deepEqual(p.photos, ['https://scontent.example/p1.jpg']);
});

test('links already in the text are not repeated; links in comments are ignored', () => {
  const p = parseStory(story());
  assert.deepEqual(p.links, []);
});

test('external link shares are unwrapped from l.facebook.com and cleaned', () => {
  const p = parseStory(story({
    attachments: [{ styles: { attachment: { story_attachment_link_renderer: { attachment: { web_link: {
      url: 'https://l.facebook.com/l.php?u=https%3A%2F%2Fdocs.google.com%2Fforms%2Fd%2Fx%3Ffbclid%3Dzzz&h=AT0',
    } } } } } }],
  }));
  assert.deepEqual(p.links, ['https://docs.google.com/forms/d/x']);
});

test('facebook and cdn addresses are never reported as external links', () => {
  assert.equal(realUrl('https://www.facebook.com/reel/1/'), null);
  assert.equal(realUrl('https://scontent.fgza2-3.fna.fbcdn.net/x.jpg'), null);
  assert.equal(realUrl('not a url'), null);
  assert.equal(realUrl('https://bit.ly/abc'), 'https://bit.ly/abc');
});

test('a shared post is read as part of the post, not as a separate post', () => {
  const s = story({
    attached_story: {
      __typename: 'Story', post_id: '222', creation_time: 1690000000,
      actors: [{ name: 'Original Author' }],
      comet_sections: { content: { story: { message: { text: 'original text' } } } },
    },
  });
  const map = new Map();
  ingest(`${JSON.stringify({ data: { node: s } })}\n`, map);
  assert.equal(map.size, 1);
  const p = map.get('111');
  assert.equal(p.shared.author, 'Original Author');
  assert.equal(p.shared.text, 'original text');
});

test('reads posts from both GraphQL lines and HTML script blocks, without duplicates', () => {
  const graphql = `${JSON.stringify({ data: { a: story() } })}\n${JSON.stringify({ data: { b: story({ post_id: '333' }) } })}`;
  const html = `<html><script type="application/json" data-x="1">${JSON.stringify({ r: [story()] })}</script></html>`;
  const map = new Map();
  ingest(graphql, map);
  ingest(html, map);
  assert.deepEqual([...map.keys()].sort(), ['111', '333']);
});

test('the same text with different spacing is not treated as an edit', () => {
  assert.equal(store.textHash('رابط  التسجيل\n\nهون'), store.textHash('رابط التسجيل هون'));
  assert.notEqual(store.textHash('رابط'), store.textHash('رابط https://x.y'));
});

test('state keeps recent posts and drops old ones', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-')), 'state.json');
  const now = Math.floor(Date.now() / 1000);
  const s = store.load(file);
  s.posts[store.key('new')] = { t: now };
  s.posts[store.key('old')] = { t: now - 60 * 86400 };
  store.save(file, s);
  const back = store.load(file);
  assert.ok(back.posts[store.key('new')]);
  assert.equal(back.posts[store.key('old')], undefined);
});

test('message is HTML-safe and flags registration posts', () => {
  const p = parseStory(story({
    comet_sections: { content: { story: { message: { text: 'رابط <b>x</b> & <script>' } } } },
  }));
  const html = postMessage(p, 'new');
  assert.match(html, /^🔴/);
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt; &amp; &lt;script&gt;'));
  assert.ok(!html.includes('<script>'));
});

test('arabic durations', () => {
  assert.equal(duration(1), 'دقيقة');
  assert.equal(duration(2), 'دقيقتين');
  assert.equal(duration(5), '5 دقائق');
  assert.equal(duration(25), '25 دقيقة');
  assert.equal(duration(120), 'ساعتين');
});

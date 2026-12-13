// Tests for the autoplay-block detection and the on-page note (0.1.6):
// the pure logic (src/autoplay-core.js) and the content script (src/autoplay.js)
// run in a vm context with a fake page, fake clock and fake timers.
//
// The bug these guard against: after the lag fix's fresh-session reload, the
// new document starts with no user activation, so Firefox's default "Block
// Audio" autoplay policy rejects YouTube's audible play() (NotAllowedError)
// and the video stays paused until the user presses play. The add-on must
// never mute or force playback around it; it detects the block and shows a
// note with the steps to allow autoplay for youtube.com. The note:
//   - shows when autoplay is blocked,
//   - stays hidden when autoplay works (the video plays, or the probe's
//     play() succeeds),
//   - goes away on Dismiss and on "Don't show again",
//   - "Don't show again" is stored, and later fresh reloads stay silent.
//   node --test test/autoplay-core.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, 'src', f), 'utf8');
const flush = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await flush(); };
const W = (id) => `https://www.youtube.com/watch?v=${id}`;

const loadCore = () => {
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(read('autoplay-core.js'), ctx);
  return ctx.YtAutoplayCore;
};
const core = loadCore();
// Objects made in the vm context have its prototypes; compare them as plain data.
const plain = (o) => JSON.parse(JSON.stringify(o));

// ---- the pure logic -------------------------------------------------------

test('parseMarker: the fresh-session marker, missing, malformed or too old', () => {
  assert.deepEqual(plain(core.parseMarker(JSON.stringify({ at: 1000, video: 'abc' }), 2000)), { at: 1000, video: 'abc' });
  assert.deepEqual(plain(core.parseMarker(JSON.stringify({ at: 1000, video: null }), 1000)), { at: 1000, video: null });
  assert.equal(core.parseMarker(null, 1000), null); // no marker: not an add-on reload
  assert.equal(core.parseMarker('not json', 1000), null);
  assert.equal(core.parseMarker(JSON.stringify({ at: 'x', video: 'a' }), 1000), null);
  assert.equal(core.parseMarker(JSON.stringify({ video: 'a' }), 1000), null);
  assert.equal(core.parseMarker(JSON.stringify({ at: 1000, video: 'a' }), 1000 + core.MAX_AGE_MS + 1), null); // too old
  assert.equal(core.parseMarker(JSON.stringify({ at: 2000, video: 'a' }), 1000), null); // from the future
});

test('probeResult: only NotAllowedError means the autoplay policy blocked it', () => {
  assert.equal(core.probeResult(Object.assign(new Error('x'), { name: 'NotAllowedError' })), 'blocked');
  assert.equal(core.probeResult(Object.assign(new Error('x'), { name: 'NotSupportedError' })), 'other');
  assert.equal(core.probeResult(new Error('x')), 'other');
  assert.equal(core.probeResult(undefined), 'playing'); // play() resolved
});

test('isPlaying', () => {
  assert.equal(core.isPlaying({ paused: false }), true);
  assert.equal(core.isPlaying({ paused: true }), false);
  assert.equal(core.isPlaying(null), false);
});

test('userInteracted: activation or input seen, and neither', () => {
  assert.equal(core.userInteracted(true, false), true);
  assert.equal(core.userInteracted(false, true), true);
  assert.equal(core.userInteracted(true, true), true);
  assert.equal(core.userInteracted(false, false), false);
  assert.equal(core.userInteracted(undefined, false), false);
});

// ---- the content script on a fake page ------------------------------------

const makeEl = (tag) => {
  const el = {
    tagName: tag, id: '', textContent: '', style: { cssText: '' },
    children: [], listeners: {}, parent: null, removed: false,
    appendChild(c) { c.parent = el; el.children.push(c); return c; },
    remove() {
      el.removed = true;
      if (el.parent) el.parent.children = el.parent.children.filter((c) => c !== el);
      el.parent = null;
    },
    addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn); },
    fire(type) { for (const fn of el.listeners[type] || []) fn({ type }); },
  };
  return el;
};
const deepText = (el) => el.textContent + el.children.map(deepText).join(' ');
const findById = (el, id) => (el.id === id ? el : el.children.map((c) => findById(c, id)).find(Boolean) || null);

// The video the fake page serves. mode is what play() does: 'blocked'
// rejects with NotAllowedError (Firefox's autoplay policy), 'allowed'
// resolves and starts it, 'error' rejects with something else.
const makeVideo = (mode, { paused = true } = {}) => ({
  paused, currentTime: 0, playCalls: 0,
  play() {
    this.playCalls++;
    if (mode === 'allowed') { this.paused = false; return Promise.resolve(); }
    if (mode === 'error') return Promise.reject(Object.assign(new Error('could not play'), { name: 'NotSupportedError' }));
    return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
  },
});

const loadPage = ({ href = W('v1'), marker, stored = {}, mode = 'blocked', paused = true, activated = false } = {}) => {
  let now = 1000;
  let timers = [];
  let nextId = 1;
  const intervals = [];
  const winListeners = {};
  const video = makeVideo(mode, { paused });
  const body = makeEl('body');
  const document = {
    body, documentElement: makeEl('html'),
    querySelector: (sel) => {
      if (sel === '#movie_player video' || sel === '#shorts-player video' || sel === 'video.html5-main-video') return video;
      if (sel === '#movie_player.ad-showing') return null;
      return null;
    },
    createElement: (tag) => makeEl(tag),
  };
  const session = new Map();
  if (marker !== undefined) session.set(core.MARKER_KEY, marker);
  const storage = { ...stored };
  const ctx = {
    URL, Promise, console: { info: () => {}, log: () => {} },
    Date: { now: () => now },
    location: { href, pathname: new URL(href).pathname },
    // As observed in the investigation: "allowed" even while Firefox blocks.
    navigator: activated
      ? { getAutoplayPolicy: () => 'allowed', userActivation: { hasBeenActive: true } }
      : { getAutoplayPolicy: () => 'allowed' },
    document,
    sessionStorage: { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) },
    browser: {
      storage: {
        local: {
          get: async (keys) => Object.fromEntries(keys.filter((k) => k in storage).map((k) => [k, storage[k]])),
          set: async (obj) => { Object.assign(storage, obj); },
        },
      },
    },
    window: { addEventListener: (type, fn) => { (winListeners[type] ||= []).push(fn); } },
    setTimeout: (fn, ms = 0) => { const id = nextId++; timers.push({ id, at: now + ms, fn }); return id; },
    clearTimeout: (id) => { timers = timers.filter((t) => t.id !== id); },
    setInterval: (fn, ms = 0) => { const id = nextId++; intervals.push({ id, at: now + ms, ms, fn }); return id; },
    clearInterval: (id) => { for (let i = intervals.length - 1; i >= 0; i--) if (intervals[i].id === id) intervals.splice(i, 1); },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  // autoplay.js alone needs the two cores: refresh-core.js for videoIdFromUrl
  // (the marker's video must be the URL's), autoplay-core.js for the logic.
  // refresh.js's marker writing has its own test in refresh-reload.test.mjs.
  for (const f of ['refresh-core.js', 'autoplay-core.js', 'autoplay.js']) vm.runInContext(read(f), ctx);

  const advance = (ms) => {
    const end = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const t = timers[0];
      if (!t || t.at > end) break;
      timers.shift();
      now = t.at;
      t.fn();
    }
    now = end;
  };
  const runIntervals = () => { for (const iv of [...intervals]) iv.fn(); };
  const prompt = () => findById(body, core.PROMPT_ID);
  // User input as the window's capture listeners see it.
  const input = (type) => { for (const fn of winListeners[type] || []) fn({ type }); };
  return { ctx, video, storage, advance, runIntervals, prompt, input, session };
};

// A fresh-session reload of v1, watched long enough for the probe to run.
const watched = async (opts) => {
  const marker = JSON.stringify({ at: 1000, video: 'v1' });
  const p = loadPage({ ...opts, marker });
  await settle(); // the storage read settles, the watch starts
  p.advance(core.WATCH_MS + 2000);
  await settle(); // the probe's play() settles, any note is built
  return p;
};

test('the video blocked by Firefox: the note shows, with the steps to allow autoplay', async () => {
  const p = await watched({ mode: 'blocked' });
  const el = p.prompt();
  assert.ok(el, 'the autoplay note is on the page');
  const text = deepText(el);
  assert.match(text, /autoplay/i);
  assert.match(text, /permissions icon/i, 'names the address-bar route');
  assert.match(text, /Allow Audio and Video/i);
  assert.match(text, /Settings/i);
  assert.match(text, /Privacy & Security/i, 'names the settings route');
  assert.match(text, /Permissions/i);
  assert.ok(findById(el, core.PROMPT_ID + '-dismiss'), 'has a Dismiss button');
  assert.ok(findById(el, core.PROMPT_ID + '-never'), "has a Don't show again button");
  assert.equal(p.video.playCalls, 1, 'the probe tried to play exactly once, unmuted');
  assert.equal(p.video.paused, true, 'and it never started the video muted or otherwise');
});

test('autoplay works: the video plays on its own, no note and no probe', async () => {
  const p = await watched({ mode: 'blocked', paused: false });
  assert.equal(p.prompt(), null, 'no note when autoplay already works');
  assert.equal(p.video.playCalls, 0, 'the add-on does not touch a video that is already playing');
});

test('the probe starts the video (autoplay allowed): no note', async () => {
  const p = await watched({ mode: 'allowed' });
  assert.equal(p.prompt(), null);
  assert.equal(p.video.playCalls, 1);
  assert.equal(p.video.paused, false, 'the probe played it with sound, never muted');
});

test('the user touched the page: no probe, so a video they paused stays paused', async () => {
  const q = loadPage({ mode: 'blocked', marker: JSON.stringify({ at: 1000, video: 'v1' }) });
  await settle();
  q.input('pointerdown'); // the user clicked the paused video, or paused it
  q.advance(core.WATCH_MS + 2000);
  await settle();
  assert.equal(q.video.playCalls, 0, 'a video the user paused is not resumed');
  assert.equal(q.prompt(), null, 'an activated page is not autoplay-blocked: no note');
});

test('the page reports user activation: no probe, no note', async () => {
  const p = loadPage({ mode: 'blocked', marker: JSON.stringify({ at: 1000, video: 'v1' }), activated: true });
  await settle();
  p.advance(core.WATCH_MS + 2000);
  await settle();
  assert.equal(p.video.playCalls, 0, 'navigator.userActivation.hasBeenActive skips the probe');
  assert.equal(p.prompt(), null);
});

test('play() rejects with another error: not an autoplay block, no note', async () => {
  const p = await watched({ mode: 'error' });
  assert.equal(p.prompt(), null);
  assert.equal(p.video.playCalls, 1);
});

test('Dismiss takes the note away', async () => {
  const p = await watched({ mode: 'blocked' });
  assert.ok(p.prompt());
  findById(p.prompt(), core.PROMPT_ID + '-dismiss').fire('click');
  assert.equal(p.prompt(), null, 'the note is gone from the page');
  assert.equal(p.storage[core.KEYS.neverShow], undefined, 'Dismiss is not stored');
});

test("Don't show again is stored, and a later fresh reload stays silent", async () => {
  const p = await watched({ mode: 'blocked' });
  assert.ok(p.prompt());
  findById(p.prompt(), core.PROMPT_ID + '-never').fire('click');
  assert.equal(p.prompt(), null, 'the note is gone');
  assert.equal(p.storage[core.KEYS.neverShow], true, 'the choice is stored');
  // The marker is consumed, so a second reload of the same kind:
  const q = await watched({ mode: 'blocked', stored: { [core.KEYS.neverShow]: true } });
  assert.equal(q.prompt(), null, 'no note after "Don\'t show again"');
  assert.equal(q.video.playCalls, 0, 'and no probe either');
});

test('the note goes away once the video starts playing', async () => {
  const p = await watched({ mode: 'blocked' });
  assert.ok(p.prompt());
  p.video.paused = false; // the user pressed play, or allowed autoplay
  p.runIntervals();
  assert.equal(p.prompt(), null);
});

test('a reload the add-on did not make: no note, no probe', async () => {
  const p = loadPage({ mode: 'blocked' }); // no marker at all
  await settle();
  p.advance(core.WATCH_MS + 2000);
  await settle();
  assert.equal(p.prompt(), null);
  assert.equal(p.video.playCalls, 0);
});

test('a stale marker is ignored', async () => {
  const p = loadPage({ mode: 'blocked', marker: JSON.stringify({ at: 1000 - core.MAX_AGE_MS - 1000, video: 'v1' }) });
  await settle();
  p.advance(core.WATCH_MS + 2000);
  await settle();
  assert.equal(p.prompt(), null);
  assert.equal(p.video.playCalls, 0);
});

test('a marker for another video (the user moved on) is ignored', async () => {
  const p = loadPage({ href: W('v2'), mode: 'blocked', marker: JSON.stringify({ at: 1000, video: 'v1' }) });
  await settle();
  p.advance(core.WATCH_MS + 2000);
  await settle();
  assert.equal(p.prompt(), null);
  assert.equal(p.video.playCalls, 0);
});
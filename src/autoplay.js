// The autoplay-block note after the lag fix's fresh-session reload. Runs in
// the extension's isolated world, after autoplay-core.js; see
// autoplay-core.js for what it does and why.
//
// Firefox's default autoplay policy ("Block Audio") rejects the fresh page's
// audible play() - every new document starts with no user activation - so the
// video the user clicked stays paused until they press play. The add-on never
// mutes or forces playback around it. What it does, on the page load that
// follows one of its own reloads only (refresh.js leaves a marker in
// sessionStorage):
// - watches the video: if it starts playing, there is nothing to say;
// - skips the probe when the user has activated or touched the page: an
//   activated page is not autoplay-blocked, and a video they paused must
//   stay paused;
// - if it stays paused for a while, probes it once with play() (unmuted):
//   NotAllowedError means the autoplay policy blocked it;
// - when blocked, shows a small note with the steps to allow autoplay for
//   youtube.com in Firefox, unless the user picked "Don't show again" (stored
//   in extension storage). The note goes away on Dismiss, on "Don't show
//   again", and as soon as the video plays.
(() => {
  'use strict';
  const core = globalThis.YtAutoplayCore;
  if (!core || globalThis.__ytAutoplayLoaded) return;
  globalThis.__ytAutoplayLoaded = true;

  const api = globalThis.browser || globalThis.chrome;
  const local = api?.storage?.local;

  // Only the page load that follows one of the add-on's own reloads: read the
  // marker refresh.js left and drop it, as playback.js does with its entry.
  let marker = null;
  try {
    const raw = sessionStorage.getItem(core.MARKER_KEY);
    if (raw !== null) sessionStorage.removeItem(core.MARKER_KEY);
    marker = core.parseMarker(raw, Date.now());
  } catch (e) { return; }
  if (!marker) return;
  // The reload may have been followed by the user moving on: only the video
  // the reload went to is watched.
  const videoId = globalThis.YtRefreshCore?.videoIdFromUrl(location.href);
  if (videoId !== marker.video) return;

  // A hint, never a verdict: navigator.getAutoplayPolicy("mediaelement")
  // answered "allowed" even while Firefox was blocking (see autoplay-core.js).
  let hint = null;
  try {
    if (typeof navigator.getAutoplayPolicy === 'function') hint = navigator.getAutoplayPolicy('mediaelement');
  } catch (e) { /* no such API */ }

  // Whether the user has activated the page since it loaded: input seen by
  // the capture listeners below, or navigator.userActivation.hasBeenActive.
  let sawInput = false;
  for (const type of ['pointerdown', 'keydown', 'touchstart']) {
    window.addEventListener(type, () => { sawInput = true; }, { capture: true, passive: true });
  }
  const activation = () => {
    try { return navigator.userActivation?.hasBeenActive; } catch (e) { return false; }
  };

  const IDS = { root: core.PROMPT_ID, dismiss: core.PROMPT_ID + '-dismiss', never: core.PROMPT_ID + '-never' };
  const CARD = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:400px;' +
    'padding:12px 14px;border-radius:10px;border:1px solid rgba(0,0,0,0.3);' +
    'background:#fff;color:#1a1a1a;font:13px/1.45 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,0.35);';
  const BUTTON = 'font:inherit;padding:4px 10px;cursor:pointer;';

  // The video of the page's main player: the Shorts player on /shorts/ pages,
  // else the watch page's (as in playback-core.js).
  const video = () => {
    const main = location.pathname.startsWith('/shorts/') ? '#shorts-player video' : '#movie_player video';
    return document.querySelector(main) || document.querySelector('video.html5-main-video');
  };
  const adShowing = () => !!document.querySelector('#movie_player.ad-showing');

  let promptEl = null;
  let pollTimer = 0;
  const hide = () => {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
    if (promptEl) { promptEl.remove(); promptEl = null; }
  };
  const show = () => {
    if (promptEl) return;
    const el = (tag, text, css) => {
      const e = document.createElement(tag);
      if (text) e.textContent = text;
      if (css) e.style.cssText = css;
      return e;
    };
    const root = el('div', null, CARD);
    root.id = IDS.root;
    root.appendChild(el('div', 'YouTube cannot autoplay with sound here', 'font-weight:600;margin-bottom:6px;'));
    root.appendChild(el('p',
      'The lag fix reloaded YouTube in a fresh page, and Firefox stopped this video from starting with sound on its own. ' +
      'Pressing play works; to let videos play by themselves, allow autoplay for youtube.com:',
      'margin:0;'));
    root.appendChild(el('p',
      'Address bar: click the permissions icon → Autoplay → Allow Audio and Video.',
      'margin:6px 0 0;'));
    root.appendChild(el('p',
      'Or: Firefox Settings → Privacy & Security → Permissions → Autoplay.',
      'margin:2px 0 0;'));
    const row = el('div', null, 'display:flex;gap:8px;margin-top:10px;');
    const dismiss = el('button', 'Dismiss', BUTTON);
    dismiss.id = IDS.dismiss;
    const never = el('button', "Don't show again", BUTTON);
    never.id = IDS.never;
    dismiss.addEventListener('click', () => hide());
    never.addEventListener('click', () => {
      hide();
      try { local?.set({ [core.KEYS.neverShow]: true }); } catch (e) { /* not stored: the note may show again */ }
    });
    row.appendChild(dismiss);
    row.appendChild(never);
    root.appendChild(row);
    promptEl = root;
    (document.body || document.documentElement).appendChild(root);
    // Gone as soon as the video plays, whatever started it.
    if (!pollTimer) pollTimer = setInterval(() => { if (core.isPlaying(video())) hide(); }, core.POLL_MS);
  };

  // The probe: play() once, unmuted. Resolves to 'playing' | 'blocked' |
  // 'other'; a play() that never settles is not a confirmed block.
  const probe = (v) => {
    let p;
    try { p = v.play(); } catch (e) { return Promise.resolve(core.probeResult(e)); }
    if (!p || typeof p.then !== 'function') return Promise.resolve('playing');
    return new Promise((resolve) => {
      const giveUp = setTimeout(() => resolve('other'), core.PROBE_TIMEOUT_MS);
      p.then(
        () => { clearTimeout(giveUp); resolve('playing'); },
        (e) => { clearTimeout(giveUp); resolve(core.probeResult(e)); },
      );
    });
  };

  const startedAt = Date.now();
  let videoSeenAt = 0;
  let probed = false;
  let finished = false;
  const tick = () => {
    if (finished) return;
    const v = video();
    if (v) {
      if (!videoSeenAt) videoSeenAt = Date.now();
      if (core.isPlaying(v)) {
        finished = true;
        console.info('[shorts-fix] the fresh page is playing on its own; nothing to do');
        return;
      }
      if (!probed && Date.now() - videoSeenAt >= core.WATCH_MS && !adShowing()) {
        // The user has activated or touched the page: an activated page is
        // not autoplay-blocked, and a video they paused must stay paused -
        // probing would resume it.
        if (core.userInteracted(activation(), sawInput)) {
          finished = true;
          console.info('[shorts-fix] the user has activated or touched the page; not probing a video they paused');
          return;
        }
        probed = true;
        probe(v).then((result) => {
          if (finished) return;
          if (result === 'blocked') {
            console.info('[shorts-fix] Firefox blocked the fresh page from autoplaying with sound (policy hint: ' +
              hint + '); showing the note with the steps to allow autoplay');
            show();
          } else {
            console.info('[shorts-fix] fresh-page playback probe came back "' + result + '"; no note');
          }
        });
      }
    }
    if (Date.now() - startedAt > core.GIVE_UP_MS) { finished = true; return; }
    setTimeout(tick, core.POLL_MS);
  };

  // "Don't show again": nothing to watch for.
  const begin = () => setTimeout(tick, core.POLL_MS);
  try {
    Promise.resolve(local?.get?.([core.KEYS.neverShow]))
      .then((got) => { if (!got?.[core.KEYS.neverShow]) begin(); })
      .catch(begin);
  } catch (e) { begin(); }
})();
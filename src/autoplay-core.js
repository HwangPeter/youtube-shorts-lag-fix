// Detecting that Firefox blocked YouTube from autoplaying with sound after
// the lag fix's fresh-session reload, and the on-page note that asks the user
// to allow autoplay: the logic, with no DOM or browser access, shared by the
// content script (src/autoplay.js) and the unit tests
// (test/autoplay-core.test.mjs). A plain script: it defines one global,
// YtAutoplayCore.
//
// Why: Firefox's default autoplay policy ("Block Audio", media.autoplay.default
// = 1) lets a document play media with sound only once the user has activated
// it. Every new YouTube document starts with no user activation, so after the
// add-on's own reload (location.replace, every N videos or "Start fresh
// session now") YouTube's audible play() is rejected with NotAllowedError and
// the video stays paused until the user presses play. Without the add-on the
// user stays in one already-activated document, so it plays. navigator.
// getAutoplayPolicy("mediaelement") is no use: it answers "allowed" even while
// Firefox blocks. Firefox gives add-ons no way to change a site's autoplay
// permission, so the only fix is the user allowing it for youtube.com.
//
// What this does, after the add-on's own reload only (refresh.js leaves a
// marker in sessionStorage, like the playback settings):
// - watches the new page's video: if it starts playing, nothing happened here
//   and there is nothing to say;
// - skips the probe when the user has activated or touched the page since the
//   load: an activated page is not autoplay-blocked, and a video the user
//   paused must stay paused;
// - if it stays paused for WATCH_MS, probes it once with play() (never muted):
//   NotAllowedError means the autoplay policy blocked it, any other outcome
//   means no note;
// - when blocked, the content script shows a small note with the steps to
//   allow autoplay (address-bar permissions icon -> Autoplay -> Allow Audio
//   and Video, or Settings -> Privacy & Security -> Permissions -> Autoplay),
//   unless the user picked "Don't show again" (stored in extension storage).
var YtAutoplayCore = (() => {
  'use strict';
  // sessionStorage key: the marker refresh.js writes just before it reloads,
  // { at, video }, so the new page knows it came from an add-on reload and
  // which video it went to. Per tab, kept over a same-tab reload.
  const MARKER_KEY = 'ytShortsFixFreshReload';
  // A marker older than this is ignored: it is meant only for the reload that
  // follows it at once.
  const MAX_AGE_MS = 60000;
  // How long the video has to be on the page and still paused before the
  // probe: long enough for a page that autoplays to have done so.
  const WATCH_MS = 5000;
  // How often the watch and the shown-note poll look at the video.
  const POLL_MS = 250;
  // After this the watch gives up (no video ever appeared, or a long ad).
  const GIVE_UP_MS = 60000;
  // A probe whose play() never settles is not a confirmed autoplay block.
  const PROBE_TIMEOUT_MS = 10000;
  // Extension storage keys.
  const KEYS = { neverShow: 'autoplayPromptNeverShow' };
  // The note's element ids on the page.
  const PROMPT_ID = 'yt-shorts-fix-autoplay';

  // The marker as { at, video } (video null when the reload went to a page
  // without one), or null when it is missing, malformed, from the future or
  // too old.
  const parseMarker = (raw, now) => {
    if (typeof raw !== 'string') return null;
    let o;
    try { o = JSON.parse(raw); } catch (e) { return null; }
    if (!o || typeof o !== 'object' || typeof o.at !== 'number') return null;
    if (!(now - o.at >= 0 && now - o.at <= MAX_AGE_MS)) return null;
    return { at: o.at, video: typeof o.video === 'string' && o.video ? o.video : null };
  };

  // Whether the video is playing right now.
  const isPlaying = (video) => !!video && video.paused === false;

  // What the probe's play() means: 'blocked' only for NotAllowedError, the
  // autoplay policy's rejection; 'playing' when it resolved; 'other' for
  // anything else (not an autoplay block, so no note).
  const probeResult = (error) => {
    if (!error) return 'playing';
    return error.name === 'NotAllowedError' ? 'blocked' : 'other';
  };

  // Whether the user has activated the page since it loaded: an activated
  // page is not autoplay-blocked, and a video the user paused must stay
  // paused - the probe must not run then, or it would resume it.
  // hasBeenActive: navigator.userActivation.hasBeenActive;
  // sawInput: input (pointer/keyboard/touch) seen since the load.
  const userInteracted = (hasBeenActive, sawInput) => hasBeenActive === true || sawInput === true;

  return {
    MARKER_KEY, MAX_AGE_MS, WATCH_MS, POLL_MS, GIVE_UP_MS, PROBE_TIMEOUT_MS, KEYS, PROMPT_ID,
    parseMarker, isPlaying, probeResult, userInteracted,
  };
})();
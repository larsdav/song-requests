// Adaptive polling, shared by the guest page, big screen and DJ booth. Pure scheduling logic with
// injectable clock / timers / visibility so it can be unit-tested with fake timers (test/poll.test.mjs).
//
// createPoller({ run, interval, ... }):
//   run()           async; resolves { ok: false } on an error / 429 / 5xx, { changed: true|false } when the
//                   page knows whether the data moved (DJ booth, big screen), anything else = ok.
//   interval(ctx)   ms until the next poll, or null to stop (guest idle stop). ctx = { now, sinceTouch,
//                   sinceChange, unchanged } (unchanged = polls in a row that came back unchanged).
//   backoff         optional ms list used after consecutive errors (guest: 15 -> 30 -> 60 -> 120 s).
//   jitter          +/- fraction applied to every delay (0.2 = +/-20 %), so phones don't poll in lockstep.
//   onStop/onResume called when interval() returns null / when a touch restarts a stopped poller.
// Hidden tabs never poll: a timer that fires while hidden parks the poller until poke() (call it on
// visibilitychange). touch() records an interaction and pulls a far-off poll forward to the fast rate.

export const SEC = 1000, MIN = 60 * SEC;

export const GUEST_POLL = { fast: 15 * SEC, fastFor: 2 * MIN, queued: 30 * SEC, idle: 60 * SEC, stopAfter: 20 * MIN, backoff: [15 * SEC, 30 * SEC, 60 * SEC, 120 * SEC], jitter: 0.2 };
export const SCREEN_POLL = { fast: 10 * SEC, mid: 20 * SEC, midAfterUnchanged: 3, slow: 30 * SEC, slowAfter: 10 * MIN, jitter: 0.1 };
export const DJ_POLL = { fast: 5 * SEC, fastFor: 5 * MIN, slow: 10 * SEC, jitter: 0.1 };

// Guests: 15 s for 2 min after any interaction, then 30 s while one of their songs is queued (so the
// "your song is playing" alert arrives within ~34 s incl. the 4 s edge cache), otherwise 60 s; stop after
// 20 min with no touch.
export function guestInterval(ctx, hasQueued, P = GUEST_POLL) {
  if (ctx.sinceTouch >= P.stopAfter) return null;
  if (ctx.sinceTouch < P.fastFor) return P.fast;
  return hasQueued ? P.queued : P.idle;
}
// Big screen: 10 s; 20 s after 3 unchanged polls in a row; 30 s after 10 min without a change.
export function screenInterval(ctx, P = SCREEN_POLL) {
  if (ctx.sinceChange >= P.slowAfter) return P.slow;
  if (ctx.unchanged >= P.midAfterUnchanged) return P.mid;
  return P.fast;
}
// DJ booth: 5 s for 5 min after any change or tap, then 10 s.
export function djInterval(ctx, P = DJ_POLL) {
  return Math.min(ctx.sinceTouch, ctx.sinceChange) < P.fastFor ? P.fast : P.slow;
}

export function createPoller(o) {
  const now = o.now || (() => Date.now());
  const setT = o.setTimeout || ((f, ms) => setTimeout(f, ms));
  const clearT = o.clearTimeout || ((t) => clearTimeout(t));
  const isHidden = o.isHidden || (() => typeof document !== 'undefined' && document.hidden);
  const random = o.random || Math.random;
  const jitter = o.jitter || 0;
  const st = { lastTouch: now(), lastChange: now(), unchanged: 0, errors: 0, stopped: true, parked: false, running: false, again: false, timer: null, dueAt: 0 };
  const ctx = () => { const t = now(); return { now: t, sinceTouch: t - st.lastTouch, sinceChange: t - st.lastChange, unchanged: st.unchanged, errors: st.errors }; };
  const jit = (ms) => Math.round(ms * (1 + (random() * 2 - 1) * jitter));
  function clear() { if (st.timer !== null) clearT(st.timer); st.timer = null; st.dueAt = 0; }
  function schedule(ms) { clear(); st.dueAt = now() + ms; st.timer = setT(tick, ms); }
  // Next delay, or null when the poller just stopped.
  function nextDelay() {
    if (st.errors && o.backoff && o.backoff.length) return jit(o.backoff[Math.min(st.errors - 1, o.backoff.length - 1)]);
    const d = o.interval(ctx());
    if (d === null || d === undefined) { st.stopped = true; clear(); if (o.onStop) o.onStop(); return null; }
    return jit(d);
  }
  function tick() {
    st.timer = null; st.dueAt = 0;
    if (isHidden()) { st.parked = true; return; }
    runNow();
  }
  async function runNow() {
    if (st.stopped) return;
    if (st.running) { st.again = true; return; }
    clear(); st.running = true; st.parked = false;
    let r;
    try { r = await o.run(); } catch { r = { ok: false }; }
    st.running = false;
    if (st.stopped) return; // stop() while the request was in flight
    if (r && r.ok === false) st.errors++;
    else {
      st.errors = 0;
      if (r && r.changed === true) { st.unchanged = 0; st.lastChange = now(); }
      else if (r && r.changed === false) st.unchanged++;
    }
    if (st.again) { st.again = false; return runNow(); }
    if (isHidden()) { st.parked = true; return; }
    const d = nextDelay();
    if (d !== null) schedule(d);
  }
  const api = {
    // First load (or restart after stop()).
    start() { st.stopped = false; st.lastTouch = now(); return runNow(); },
    // Stop for good (DJ logout). No onStop callback.
    stop() { st.stopped = true; st.parked = false; clear(); },
    // An interaction: restart a stopped (idle) poller, or pull a slow pending poll forward.
    touch() {
      st.lastTouch = now();
      if (st.stopped) { st.stopped = false; if (o.onResume) o.onResume(); return runNow(); }
      if (st.running || st.parked || st.errors || st.timer === null) return;
      const d = o.interval(ctx());
      if (d !== null && d !== undefined && st.dueAt - now() > d) schedule(jit(d));
    },
    // Poll right now (tab became visible, after a vote): also counts as an interaction.
    poke() {
      st.lastTouch = now();
      if (st.stopped) { st.stopped = false; if (o.onResume) o.onResume(); }
      return runNow();
    },
    // The page saw new data outside a poll (e.g. after its own write).
    changed() { st.unchanged = 0; st.lastChange = now(); },
    state: () => ({ ...st, ...ctx(), pending: st.timer !== null ? st.dueAt - now() : null }),
  };
  return api;
}

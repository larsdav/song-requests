// Live updates: a WebSocket to /api/e/<slug>/live (one Durable Object per event, EventLive in src/worker.js).
// The socket only carries "something changed" nudges ({"t":"changed"}); the page then fetches the data it
// already polls for (with ?rev=, so a nudge that changed nothing it shows costs a tiny reply). Each nudge
// carries the event's new rev; `live.rev` is the highest seen, sent as ?min= so the server never answers a
// nudge with a stale edge-cached copy. Polling keeps
// running as a slow safety net (LIVE_POLL in public/lib/poll.js) and takes over at the fast rate whenever
// the socket is down. Injectable WebSocket / timers / visibility so it can be unit-tested (test/live.test.mjs).
//
// createLive({ onChange, onState, debounce, ... }) -> { setSlug(slug), connected, stop() }
//   onChange()      a change happened (debounced with a random delay so a room of phones doesn't fetch at
//                   the same instant), or the socket reconnected after a gap (a nudge may have been missed).
//   onState(bool)   the socket connected (true) or dropped (false).
//   debounce        [min, max] ms of random delay before onChange (guests [250, 1500], DJ / screen smaller).
// The socket closes while the tab is hidden and reopens when it's visible again. Retries back off
// 1 -> 2 -> 5 -> 10 -> 30 s; after GIVE_UP failed attempts in a row that never opened (live updates are
// switched off on the server, or something on the network blocks WebSockets) it stops trying and the page
// just keeps polling at the fallback rate.

export const LIVE = { retry: [1000, 2000, 5000, 10000, 30000], ping: 30000, giveUp: 6 };

export function createLive(o) {
  const WS = o.WebSocket || (typeof WebSocket !== 'undefined' ? WebSocket : null);
  const setT = o.setTimeout || ((f, ms) => setTimeout(f, ms));
  const clearT = o.clearTimeout || ((t) => clearTimeout(t));
  const isHidden = o.isHidden || (() => typeof document !== 'undefined' && document.hidden);
  const random = o.random || Math.random;
  const [dMin, dMax] = o.debounce || [250, 1500];
  const loc = o.location || (typeof location !== 'undefined' ? location : { protocol: 'https:', host: '' });
  const st = { rev: 0, slug: '', ws: null, connected: false, everOpened: false, fails: 0, retryTimer: null, pingTimer: null, nudgeTimer: null, stopped: false, gaveUp: false };

  const setState = (v) => { if (st.connected !== v) { st.connected = v; if (o.onState) o.onState(v); } };
  function nudge() {
    if (st.nudgeTimer !== null) return; // one fetch per burst of changes
    st.nudgeTimer = setT(() => { st.nudgeTimer = null; o.onChange(); }, Math.round(dMin + random() * (dMax - dMin)));
  }
  function clearTimers() {
    if (st.retryTimer !== null) clearT(st.retryTimer);
    if (st.pingTimer !== null) clearT(st.pingTimer);
    st.retryTimer = st.pingTimer = null;
  }
  function close() {
    clearTimers();
    const ws = st.ws; st.ws = null;
    if (ws) { ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null; try { ws.close(1000, 'bye'); } catch {} }
    setState(false);
  }
  function open() {
    if (!WS || st.stopped || st.gaveUp || !st.slug || st.ws || isHidden()) return;
    const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try { ws = new WS(`${proto}//${loc.host}/api/e/${encodeURIComponent(st.slug)}/live`); } catch { return retry(false); }
    st.ws = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      const missed = st.everOpened; // reconnect: changes may have happened while we were away
      st.everOpened = true; st.fails = 0;
      setState(true);
      const ping = () => { st.pingTimer = setT(() => { try { ws.send('ping'); } catch {} ping(); }, LIVE.ping); };
      ping(); // keeps phone NATs and proxies from dropping a quiet socket; answered without waking the DO
      if (missed) nudge();
    };
    ws.onmessage = (e) => {
      if (e.data === 'pong') return;
      let m = null; try { m = JSON.parse(e.data); } catch {}
      if (m && m.t === 'changed') { if (Number(m.rev) > st.rev) st.rev = Number(m.rev); nudge(); }
    };
    ws.onclose = ws.onerror = () => {
      if (st.ws !== ws) return;
      st.ws = null; clearTimers(); setState(false);
      retry(opened);
    };
  }
  function retry(hadOpened) {
    if (st.stopped || isHidden()) return;
    if (!hadOpened && ++st.fails >= LIVE.giveUp && !st.everOpened) { st.gaveUp = true; return; }
    const n = hadOpened ? 0 : Math.min(st.fails - 1, LIVE.retry.length - 1);
    const ms = Math.round(LIVE.retry[Math.max(0, n)] * (0.8 + random() * 0.4));
    st.retryTimer = setT(() => { st.retryTimer = null; open(); }, ms);
  }
  if (!o.noVisibility && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => { if (isHidden()) close(); else open(); });
  }
  return {
    // Follow an event (DJ booth switching events, or the first load). Same slug = no-op.
    setSlug(slug) {
      slug = slug || '';
      if (slug === st.slug) { open(); return; }
      close(); st.slug = slug; st.rev = 0; st.fails = 0; st.everOpened = false; st.gaveUp = false;
      open();
    },
    get connected() { return st.connected; },
    // Highest event rev announced by a nudge (0 = none yet); pages send it as ?min= so the server skips a stale cache.
    get rev() { return st.rev; },
    get gaveUp() { return st.gaveUp; },
    stop() { st.stopped = true; if (st.nudgeTimer !== null) clearT(st.nudgeTimer); st.nudgeTimer = null; close(); },
    start() { st.stopped = false; open(); },
    // For tests: the visibility handler.
    visibility() { if (isHidden()) close(); else open(); },
  };
}

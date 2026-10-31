// Adaptive polling schedule (public/lib/poll.js) with a fake clock and fake timers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPoller, guestInterval, screenInterval, djInterval, GUEST_POLL, LIVE_POLL, SEC, MIN } from '../public/lib/poll.js';

// Fake clock: timers fire in order as time advances; microtasks are flushed after each one.
function fakeClock() {
  let t = 1_000_000, seq = 0;
  const timers = new Map();
  const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const clock = {
    now: () => t,
    setTimeout: (f, ms) => { const id = ++seq; timers.set(id, { at: t + ms, f }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    pending: () => timers.size,
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        await flush();
        let next = null;
        for (const [id, x] of timers) if (x.at <= end && (!next || x.at < next[1].at)) next = [id, x];
        if (!next) break;
        timers.delete(next[0]); t = next[1].at; next[1].f(); await flush();
      }
      t = end; await flush();
    },
  };
  return clock;
}
// A poller wired to the fake clock that records poll times (seconds since start).
function setup({ interval, backoff, result = () => ({}), hidden = () => false, onStop }) {
  const c = fakeClock();
  const t0 = c.now();
  const polls = [];
  const p = createPoller({
    run: async () => { polls.push((c.now() - t0) / SEC); return result(polls.length); },
    interval, backoff, jitter: 0, now: c.now, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, isHidden: hidden, onStop,
  });
  return { c, p, polls, t0 };
}

test('interval functions follow the approved schedule', () => {
  const g = (sinceTouch, q, live = false) => guestInterval({ sinceTouch, live }, q);
  assert.equal(g(0, false), 8 * SEC); assert.equal(g(119 * SEC, true), 8 * SEC);
  assert.equal(g(2 * MIN, true), 15 * SEC); assert.equal(g(2 * MIN, false), 30 * SEC);
  assert.equal(g(20 * MIN, true), null);
  const s = (unchanged, sinceChange, live = false) => screenInterval({ unchanged, sinceChange, live });
  assert.equal(s(0, 0), 5 * SEC); assert.equal(s(2, 0), 5 * SEC); assert.equal(s(3, 0), 10 * SEC); assert.equal(s(0, 10 * MIN), 20 * SEC);
  const d = (sinceTouch, sinceChange, live = false) => djInterval({ sinceTouch, sinceChange, live });
  assert.equal(d(0, 99 * MIN), 3 * SEC); assert.equal(d(99 * MIN, 4 * MIN), 3 * SEC); assert.equal(d(5 * MIN, 5 * MIN), 6 * SEC);
  // Live socket connected: polling is only a safety net.
  assert.equal(g(0, false, true), LIVE_POLL.guest); assert.equal(g(10 * MIN, true, true), 2 * MIN);
  assert.equal(g(20 * MIN, false, true), null, 'idle guest with nothing queued still stops');
  assert.equal(g(45 * MIN, true, true), 2 * MIN, 'a queued guest stays live for the "now playing" alert');
  assert.equal(s(0, 0, true), MIN); assert.equal(d(0, 0, true), 30 * SEC);
});

const steps = (from, to, step) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);

test('guest idle: 8 s for 2 min, then 30 s, then stops after 20 min and a touch restarts it', async () => {
  let stopped = 0;
  const { c, p, polls } = setup({ interval: (ctx) => guestInterval(ctx, false), onStop: () => stopped++ });
  p.start();
  await c.advance(2 * MIN);
  assert.deepEqual(polls, steps(0, 120, 8));
  await c.advance(20 * MIN);
  assert.deepEqual(polls.slice(16), steps(150, 1200, 30));
  assert.equal(stopped, 1, '"Tap to refresh" shown once');
  assert.equal(c.pending(), 0, 'no timer left: polling stopped');
  const n = polls.length;
  await c.advance(10 * MIN);
  assert.equal(polls.length, n, 'no polls while stopped');
  p.touch(); await c.advance(0);
  assert.equal(polls.length, n + 1, 'a tap polls right away');
  await c.advance(8 * SEC);
  assert.equal(polls.length, n + 2, 'and goes back to 8 s');
});

test('guest with a queued request polls every 15 s after the first 2 min', async () => {
  const { c, p, polls } = setup({ interval: (ctx) => guestInterval(ctx, true) });
  p.start();
  await c.advance(5 * MIN);
  assert.deepEqual(polls.filter((s) => s > 120), steps(135, 300, 15));
});

test('touch pulls a slow pending poll forward to the fast rate', async () => {
  const { c, p, polls } = setup({ interval: (ctx) => guestInterval(ctx, false) });
  p.start();
  await c.advance(3 * MIN); // last poll at 180 s, next due at 210 s
  assert.equal(polls.at(-1), 180);
  await c.advance(10 * SEC);
  p.touch();
  await c.advance(8 * SEC);
  assert.equal(polls.at(-1), 198, 'polled 8 s after the touch instead of waiting for 210 s');
});

test('hidden tab: no polls while hidden; becoming visible polls at once', async () => {
  let hidden = false;
  const { c, p, polls } = setup({ interval: (ctx) => guestInterval(ctx, false), hidden: () => hidden });
  p.start();
  await c.advance(16 * SEC);
  assert.deepEqual(polls, [0, 8, 16]);
  hidden = true;
  await c.advance(10 * MIN);
  assert.deepEqual(polls, [0, 8, 16], 'parked while hidden');
  assert.equal(c.pending(), 0);
  hidden = false; p.poke(); await c.advance(0);
  assert.equal(polls.length, 4); assert.equal(polls[3], 616);
  await c.advance(8 * SEC);
  assert.equal(polls.length, 5, 'fast rate again after coming back');
});

test('errors back off 15 -> 30 -> 60 -> 120 s, then reset on success', async () => {
  let failUntil = 6;
  const { c, p, polls } = setup({ interval: (ctx) => guestInterval(ctx, false), backoff: GUEST_POLL.backoff, result: (n) => (n <= failUntil ? { ok: false } : {}) });
  p.start();
  await c.advance(15 * SEC + 30 * SEC + 60 * SEC + 120 * SEC + 120 * SEC + 120 * SEC);
  assert.deepEqual(polls, [0, 15, 45, 105, 225, 345, 465], 'gaps 15, 30, 60, 120, 120, 120');
  await c.advance(30 * SEC);
  assert.equal(polls.at(-1), 495, 'back to the normal idle schedule (30 s) after a success, not 120 s');
});

test('big screen: 5 s, 10 s after 3 unchanged polls, 20 s after 10 min, change resets to 5 s', async () => {
  let changeAt = new Set([1]);
  const { c, p, polls } = setup({ interval: screenInterval, result: (n) => ({ changed: changeAt.has(n) }) });
  p.start();
  await c.advance(35 * SEC);
  assert.deepEqual(polls, [0, 5, 10, 15, 25, 35]);
  await c.advance(10 * MIN);
  const gaps = polls.slice(1).map((x, i) => x - polls[i]);
  assert.equal(gaps.at(-1), 20, 'slow 20 s after 10 min without a change');
  changeAt = new Set([polls.length + 1]);
  const before = polls.length;
  await c.advance(20 * SEC + 5 * SEC);
  assert.equal(polls[before + 1] - polls[before], 5, 'a change resets to 5 s');
});

test('DJ booth: 3 s for 5 min after a change or tap, then 6 s', async () => {
  const { c, p, polls } = setup({ interval: djInterval, result: (n) => ({ changed: n === 1 }) });
  p.start();
  await c.advance(5 * MIN + 12 * SEC);
  const gaps = polls.slice(1).map((x, i) => x - polls[i]);
  assert.ok(gaps.slice(0, 100).every((g) => g === 3), 'fast for the first 5 minutes');
  assert.equal(gaps.at(-1), 6, 'then 6 s');
  p.touch();
  const n = polls.length;
  await c.advance(3 * SEC);
  assert.equal(polls.length, n + 1, 'a tap brings back 3 s');
  p.stop();
  await c.advance(MIN);
  assert.equal(polls.length, n + 1, 'stop() (logout) ends polling');
});

test('live socket: slow safety-net polls; a drop pulls the next poll forward; refresh() is not a touch', async () => {
  let live = true, stopped = 0;
  const c = fakeClock(); const t0 = c.now(); const polls = [];
  const p = createPoller({ run: async () => { polls.push((c.now() - t0) / SEC); return {}; }, interval: (ctx) => guestInterval(ctx, false),
    jitter: 0, now: c.now, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, isHidden: () => false, isLive: () => live, onStop: () => stopped++ });
  p.start();
  await c.advance(5 * MIN);
  assert.deepEqual(polls, [0, 120, 240], 'every 2 min while live');
  p.refresh(); await c.advance(0); // a live nudge
  assert.equal(polls.at(-1), 300);
  live = false; p.reschedule(); // socket dropped: fallback rate (30 s, 2+ min after the last touch)
  await c.advance(30 * SEC);
  assert.equal(polls.at(-1), 330, 'polled 30 s after the drop instead of waiting 2 min');
  live = true;
  for (let i = 0; i < 20; i++) { p.refresh(); await c.advance(MIN); } // nudges keep coming...
  assert.equal(stopped, 1, '...but they are not taps, so the idle guest page still stops after 20 min');
});

test('jitter stays within +/-20 %', async () => {
  const c = fakeClock(); const times = [];
  let r = 0; const rnd = () => [0, 1, 0.5, 0.999, 0.001][r++ % 5];
  const p = createPoller({ run: async () => { times.push(c.now()); return {}; }, interval: () => 15 * SEC, jitter: 0.2, random: rnd, now: c.now, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, isHidden: () => false });
  p.start(); await c.advance(3 * MIN);
  const gaps = times.slice(1).map((x, i) => x - times[i]);
  assert.ok(gaps.every((g) => g >= 12 * SEC && g <= 18 * SEC), JSON.stringify(gaps));
  assert.ok(new Set(gaps).size > 1);
});

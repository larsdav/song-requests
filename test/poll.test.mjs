// Adaptive polling schedule (public/lib/poll.js) with a fake clock and fake timers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPoller, guestInterval, screenInterval, djInterval, GUEST_POLL, SEC, MIN } from '../public/lib/poll.js';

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
  const g = (sinceTouch, q) => guestInterval({ sinceTouch }, q);
  assert.equal(g(0, false), 15 * SEC); assert.equal(g(119 * SEC, true), 15 * SEC);
  assert.equal(g(2 * MIN, true), 30 * SEC); assert.equal(g(2 * MIN, false), 60 * SEC);
  assert.equal(g(20 * MIN, true), null);
  const s = (unchanged, sinceChange) => screenInterval({ unchanged, sinceChange });
  assert.equal(s(0, 0), 10 * SEC); assert.equal(s(2, 0), 10 * SEC); assert.equal(s(3, 0), 20 * SEC); assert.equal(s(0, 10 * MIN), 30 * SEC);
  const d = (sinceTouch, sinceChange) => djInterval({ sinceTouch, sinceChange });
  assert.equal(d(0, 99 * MIN), 5 * SEC); assert.equal(d(99 * MIN, 4 * MIN), 5 * SEC); assert.equal(d(5 * MIN, 5 * MIN), 10 * SEC);
});

test('guest idle: 15 s for 2 min, then 60 s, then stops after 20 min and a touch restarts it', async () => {
  let stopped = 0;
  const { c, p, polls } = setup({ interval: (ctx) => guestInterval(ctx, false), onStop: () => stopped++ });
  p.start();
  await c.advance(2 * MIN);
  assert.deepEqual(polls, [0, 15, 30, 45, 60, 75, 90, 105, 120]);
  await c.advance(20 * MIN);
  assert.deepEqual(polls.slice(9), [180, 240, 300, 360, 420, 480, 540, 600, 660, 720, 780, 840, 900, 960, 1020, 1080, 1140, 1200]);
  assert.equal(stopped, 1, '"Tap to refresh" shown once');
  assert.equal(c.pending(), 0, 'no timer left: polling stopped');
  const n = polls.length;
  await c.advance(10 * MIN);
  assert.equal(polls.length, n, 'no polls while stopped');
  p.touch(); await c.advance(0);
  assert.equal(polls.length, n + 1, 'a tap polls right away');
  await c.advance(15 * SEC);
  assert.equal(polls.length, n + 2, 'and goes back to 15 s');
});

test('guest with a queued request polls every 30 s after the first 2 min', async () => {
  const { c, p, polls } = setup({ interval: (ctx) => guestInterval(ctx, true) });
  p.start();
  await c.advance(5 * MIN);
  assert.deepEqual(polls.filter((s) => s > 120), [150, 180, 210, 240, 270, 300]);
});

test('touch pulls a slow pending poll forward to the fast rate', async () => {
  const { c, p, polls } = setup({ interval: (ctx) => guestInterval(ctx, false) });
  p.start();
  await c.advance(3 * MIN); // last poll at 180 s, next due at 240 s
  assert.equal(polls.at(-1), 180);
  await c.advance(10 * SEC);
  p.touch();
  await c.advance(15 * SEC);
  assert.equal(polls.at(-1), 205, 'polled 15 s after the touch instead of waiting for 240 s');
});

test('hidden tab: no polls while hidden; becoming visible polls at once', async () => {
  let hidden = false;
  const { c, p, polls } = setup({ interval: (ctx) => guestInterval(ctx, false), hidden: () => hidden });
  p.start();
  await c.advance(30 * SEC);
  assert.deepEqual(polls, [0, 15, 30]);
  hidden = true;
  await c.advance(10 * MIN);
  assert.deepEqual(polls, [0, 15, 30], 'parked while hidden');
  assert.equal(c.pending(), 0);
  hidden = false; p.poke(); await c.advance(0);
  assert.equal(polls.length, 4); assert.equal(polls[3], 630);
  await c.advance(15 * SEC);
  assert.equal(polls.length, 5, 'fast rate again after coming back');
});

test('errors back off 15 -> 30 -> 60 -> 120 s, then reset on success', async () => {
  let failUntil = 6;
  const { c, p, polls } = setup({ interval: (ctx) => guestInterval(ctx, false), backoff: GUEST_POLL.backoff, result: (n) => (n <= failUntil ? { ok: false } : {}) });
  p.start();
  await c.advance(15 * SEC + 30 * SEC + 60 * SEC + 120 * SEC + 120 * SEC + 120 * SEC);
  assert.deepEqual(polls, [0, 15, 45, 105, 225, 345, 465], 'gaps 15, 30, 60, 120, 120, 120');
  await c.advance(60 * SEC);
  assert.equal(polls.at(-1), 525, 'back to the normal idle schedule (60 s) after a success, not 120 s');
});

test('big screen: 10 s, 20 s after 3 unchanged polls, 30 s after 10 min, change resets to 10 s', async () => {
  let changeAt = new Set([1]);
  const { c, p, polls } = setup({ interval: screenInterval, result: (n) => ({ changed: changeAt.has(n) }) });
  p.start();
  await c.advance(70 * SEC);
  assert.deepEqual(polls, [0, 10, 20, 30, 50, 70]);
  await c.advance(10 * MIN);
  const gaps = polls.slice(1).map((x, i) => x - polls[i]);
  assert.equal(gaps.at(-1), 30, 'slow 30 s after 10 min without a change');
  changeAt = new Set([polls.length + 1]);
  const before = polls.length;
  await c.advance(30 * SEC + 10 * SEC);
  assert.equal(polls[before + 1] - polls[before], 10, 'a change resets to 10 s');
});

test('DJ booth: 5 s for 5 min after a change or tap, then 10 s', async () => {
  const { c, p, polls } = setup({ interval: djInterval, result: (n) => ({ changed: n === 1 }) });
  p.start();
  await c.advance(5 * MIN + 20 * SEC);
  const gaps = polls.slice(1).map((x, i) => x - polls[i]);
  assert.ok(gaps.slice(0, 59).every((g) => g === 5), 'fast for the first 5 minutes');
  assert.equal(gaps.at(-1), 10, 'then 10 s');
  p.touch();
  const n = polls.length;
  await c.advance(5 * SEC);
  assert.equal(polls.length, n + 1, 'a tap brings back 5 s');
  p.stop();
  await c.advance(MIN);
  assert.equal(polls.length, n + 1, 'stop() (logout) ends polling');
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

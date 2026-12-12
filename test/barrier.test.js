const assert = require("node:assert/strict");
const test = require("node:test");
const { createBarrier, BarrierTimeoutError } = require("../test-support/barrier.js");

test("all parties are released together once the last one arrives", async () => {
  const barrier = createBarrier(2, { label: "pair" });
  const order = [];
  const first = barrier.arrive().then(() => order.push("first"));
  assert.deepEqual(order, []);
  await Promise.all([first, barrier.arrive().then(() => order.push("second"))]);
  assert.equal(order.length, 2);
});

test("a missing party fails every waiter explicitly instead of passing silently", async () => {
  const barrier = createBarrier(2, { timeoutMs: 30, label: "lonely" });
  await assert.rejects(barrier.arrive(), (error) => error instanceof BarrierTimeoutError && /lonely.*1\/2/.test(error.message));
});

test("an unexpected extra arrival is an error", () => {
  const barrier = createBarrier(2, { timeoutMs: 1000 });
  barrier.arrive();
  barrier.arrive();
  assert.throws(() => barrier.arrive(), /more than 2 arrivals/);
});

test("a barrier needs at least two parties", () => {
  assert.throws(() => createBarrier(1), RangeError);
});

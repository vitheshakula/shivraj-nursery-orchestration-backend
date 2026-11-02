const assert = require("node:assert/strict");
const test = require("node:test");
const {
  ClientIpThrottlerGuard,
} = require("../dist/common/guards/client-ip-throttler.guard.js");

const guard = Object.create(ClientIpThrottlerGuard.prototype);

test("rate limits are keyed on the Cloudflare client IP", async () => {
  const tracker = await guard.getTracker({
    ip: "10.0.0.1",
    headers: { "cf-connecting-ip": " 203.0.113.7 " },
  });
  assert.equal(tracker, "203.0.113.7");
});

test("different Cloudflare clients behind one peer get separate buckets", async () => {
  const a = await guard.getTracker({ ip: "10.0.0.1", headers: { "cf-connecting-ip": "203.0.113.7" } });
  const b = await guard.getTracker({ ip: "10.0.0.1", headers: { "cf-connecting-ip": "198.51.100.9" } });
  assert.notEqual(a, b);
});

test("falls back to the socket IP without the Cloudflare header", async () => {
  assert.equal(await guard.getTracker({ ip: "127.0.0.1", headers: {} }), "127.0.0.1");
});

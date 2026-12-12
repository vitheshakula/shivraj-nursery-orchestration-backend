const assert = require("node:assert/strict");
const test = require("node:test");
const {
  readClientIpSource,
  readTrustProxyHops,
  resolveClientIp,
  readJwtSecret,
} = require("../dist/common/security/security-config.js");

test("by default the socket address is the client identity and forwarding headers are ignored", () => {
  const req = { ip: "10.0.0.1", headers: { "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.9" } };
  assert.equal(resolveClientIp(req, readClientIpSource({})), "10.0.0.1");
});

test("the Cloudflare header is used only when configured, and only if it is a valid IP address", () => {
  const source = readClientIpSource({ CLIENT_IP_SOURCE: "cf-connecting-ip" });
  assert.equal(resolveClientIp({ ip: "10.0.0.1", headers: { "cf-connecting-ip": " 203.0.113.7 " } }, source), "203.0.113.7");
  assert.equal(resolveClientIp({ ip: "10.0.0.1", headers: { "cf-connecting-ip": ["2001:db8::1", "x"] } }, source), "2001:db8::1");
  assert.equal(resolveClientIp({ ip: "10.0.0.1", headers: { "cf-connecting-ip": "not-an-ip" } }, source), "10.0.0.1");
  assert.equal(resolveClientIp({ ip: "10.0.0.1", headers: {} }, source), "10.0.0.1");
  assert.equal(resolveClientIp({ headers: {} }, source), "unknown");
});

test("client identity settings are validated", () => {
  assert.throws(() => readClientIpSource({ CLIENT_IP_SOURCE: "x-real-ip" }), /CLIENT_IP_SOURCE/);
  assert.equal(readTrustProxyHops({}), 0);
  assert.equal(readTrustProxyHops({ TRUST_PROXY_HOPS: "2" }), 2);
  for (const bad of ["-1", "abc", "1.5", "6"]) assert.throws(() => readTrustProxyHops({ TRUST_PROXY_HOPS: bad }), /TRUST_PROXY_HOPS/);
});

test("JWT secrets must be present, long enough and not repetitive, and are never echoed", () => {
  assert.throws(() => readJwtSecret({}), /not configured/);
  const weak = "a".repeat(40);
  assert.throws(() => readJwtSecret({ JWT_SECRET: weak }), (error) => /too weak/.test(error.message) && !error.message.includes(weak));
  assert.throws(() => readJwtSecret({ JWT_SECRET: "short" }), /too weak/);
  assert.equal(readJwtSecret({ JWT_SECRET: "0123456789abcdef0123456789abcdef" }), "0123456789abcdef0123456789abcdef");
});

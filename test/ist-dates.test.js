// SRN-IMP-08: Asia/Kolkata reporting boundaries. Pure, no database. Every instant is an explicit UTC string.
const assert = require("node:assert/strict");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
require("ts-node/register/transpile-only");
const ist = require("../src/common/dates/ist.ts");

const iso = (d) => d.toISOString();
const range = (r) => [iso(r.start), iso(r.end)];

test("an IST day runs from 18:30 UTC to 18:30 UTC, so the UTC date and IST date differ", () => {
  // 2026-12-12T18:29:59.999Z is 23:59:59.999 IST on Dec 12; one millisecond later is Dec 13 IST.
  assert.deepEqual(range(ist.istPeriod("today", new Date("2026-12-12T18:29:59.999Z"))), ["2026-12-11T18:30:00.000Z", "2026-12-12T18:30:00.000Z"]);
  assert.deepEqual(range(ist.istPeriod("today", new Date("2026-12-12T18:30:00.000Z"))), ["2026-12-12T18:30:00.000Z", "2026-12-13T18:30:00.000Z"]);
  // 00:10 UTC on Dec 13 is still 05:40 IST on Dec 13; 23:00 UTC Dec 12 is already Dec 13 IST.
  assert.equal(ist.istDateString(new Date("2026-12-12T23:00:00Z")), "2026-12-13");
  assert.equal(ist.istDateString(new Date("2026-12-12T18:29:59Z")), "2026-12-12");
});

test("yesterday, this week (Monday to Sunday), this month and this year", () => {
  const now = new Date("2026-12-12T10:00:00Z"); // Saturday 15:30 IST
  assert.deepEqual(range(ist.istPeriod("yesterday", now)), ["2026-12-10T18:30:00.000Z", "2026-12-11T18:30:00.000Z"]);
  assert.deepEqual(range(ist.istPeriod("this-week", now)), ["2026-12-06T18:30:00.000Z", "2026-12-13T18:30:00.000Z"]); // Mon Dec 7 .. Mon Dec 14
  // Sunday 23:59 IST is still the old week; Monday 00:00 IST starts the next.
  assert.equal(iso(ist.istPeriod("this-week", new Date("2026-12-13T18:29:59Z")).start), "2026-12-06T18:30:00.000Z");
  assert.equal(iso(ist.istPeriod("this-week", new Date("2026-12-13T18:30:00Z")).start), "2026-12-13T18:30:00.000Z");
  assert.deepEqual(range(ist.istPeriod("this-month", now)), ["2026-11-30T18:30:00.000Z", "2026-12-31T18:30:00.000Z"]);
});

test("month and year boundaries, including a leap February", () => {
  assert.deepEqual(range(ist.istPeriod("this-month", new Date("2026-12-31T18:30:00Z"))), ["2026-12-31T18:30:00.000Z", "2027-01-31T18:30:00.000Z"]);
  assert.deepEqual(range(ist.istPeriod("yesterday", new Date("2027-01-01T00:00:00Z"))), ["2026-12-30T18:30:00.000Z", "2026-12-31T18:30:00.000Z"]);
  assert.deepEqual(range(ist.istPeriod("this-month", new Date("2028-02-10T00:00:00Z"))), ["2028-01-31T18:30:00.000Z", "2028-02-29T18:30:00.000Z"]);
  assert.equal(ist.istMonthKey(new Date("2026-11-30T18:30:00Z")), "2026-12");
  assert.equal(ist.istMonthKey(new Date("2026-11-30T18:29:59Z")), "2026-11");
});

test("custom ranges are inclusive calendar dates: a single day is one IST day", () => {
  assert.deepEqual(range(ist.istRangeFromDates("2026-12-12", "2026-12-12")), ["2026-12-11T18:30:00.000Z", "2026-12-12T18:30:00.000Z"]);
  assert.deepEqual(range(ist.istRangeFromDates("2026-12-30", "2027-01-02")), ["2026-12-29T18:30:00.000Z", "2027-01-02T18:30:00.000Z"]);
  const r = ist.istRangeFromDates("2026-12-12", "2026-12-13");
  assert.deepEqual([r.from, r.to], ["2026-12-12", "2026-12-13"]);
});

test("invalid and inverted ranges are rejected with 400", () => {
  for (const [from, to] of [["2026-12-13", "2026-12-12"], ["2026-02-30", "2026-03-01"], ["12/12/2026", "2026-12-13"], ["2026-12-12", ""], [undefined, "2026-12-12"], ["2026-13-01", "2026-13-02"], ["2026-12-12T00:00:00Z", "2026-12-13"]]) {
    assert.throws(() => ist.istRangeFromDates(from, to), (e) => e.getStatus() === 400, `${from}..${to}`);
  }
  assert.throws(() => ist.istPeriod("fortnight", new Date()), (e) => e.getStatus() === 400);
});

test("results do not depend on the host timezone", () => {
  const script = `require("ts-node/register/transpile-only");const i=require("./src/common/dates/ist.ts");const n=new Date("2026-12-12T18:30:00Z");console.log(JSON.stringify([i.istPeriod("today",n),i.istPeriod("this-week",n),i.istPeriod("this-month",n),i.istMonthKey(n)]))`;
  const run = (tz) => spawnSync(process.execPath, ["-e", script], { cwd: require("node:path").resolve(__dirname, ".."), env: { ...process.env, TZ: tz }, encoding: "utf8" }).stdout;
  const a = run("America/Los_Angeles");
  assert.ok(a.length > 10);
  assert.equal(run("Pacific/Auckland"), a);
  assert.equal(run("UTC"), a);
});

"use strict";
// Deterministic rendezvous for concurrency tests. Every party calls arrive();
// all of them are released together once the last one has arrived. If that does
// not happen in time, every waiting party is rejected with BarrierTimeoutError,
// so a lost interleaving fails the test loudly instead of silently passing.

class BarrierTimeoutError extends Error {
  constructor(label, arrived, parties, timeoutMs) {
    super(`barrier "${label}" timed out after ${timeoutMs}ms with ${arrived}/${parties} parties`);
    this.name = "BarrierTimeoutError";
  }
}

function createBarrier(parties, { timeoutMs = 5000, label = "barrier" } = {}) {
  if (!Number.isInteger(parties) || parties < 2) throw new RangeError("a barrier needs at least 2 parties");
  let arrived = 0;
  let timer;
  let release;
  let fail;
  const gate = new Promise((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  gate.catch(() => {}); // each waiter observes the rejection itself

  return {
    get arrived() {
      return arrived;
    },
    arrive() {
      if (arrived >= parties) {
        throw new Error(`barrier "${label}" received more than ${parties} arrivals`);
      }
      arrived += 1;
      if (arrived === 1) {
        // Deliberately NOT unref'd: when this timer is the only thing a test waits on, an unref'd timer lets the
        // event loop drain first and Node 22's test runner cancels the test ("event loop has already resolved").
        // It is cleared as soon as the last party arrives, so a passing test never waits on it.
        timer = setTimeout(() => fail(new BarrierTimeoutError(label, arrived, parties, timeoutMs)), timeoutMs);
      }
      if (arrived === parties) {
        clearTimeout(timer);
        release();
      }
      return gate;
    },
  };
}

module.exports = { createBarrier, BarrierTimeoutError };

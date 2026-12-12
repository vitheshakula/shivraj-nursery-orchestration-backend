"use strict";
// Deterministic interleaving helpers for real-database concurrency tests.
//
// `hold` pauses a caller at a chosen database call until the test releases it.
// The test then waits until the second caller has either reached the same point
// (no locking: both are inside the critical section) or is visibly blocked on a
// row lock inside PostgreSQL (locking works). Neither outcome is a timeout pass:
// if neither happens, `waitUntil` throws.

class ConcurrencyTimeoutError extends Error {
  constructor(label, timeoutMs) {
    super(`condition "${label}" not met within ${timeoutMs}ms`);
    this.name = "ConcurrencyTimeoutError";
  }
}

async function waitUntil(predicate, { label, timeoutMs = 10000, intervalMs = 20 }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new ConcurrencyTimeoutError(label, timeoutMs);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** Pauses each caller of `pass()` until `release()`; later callers pass straight through. */
function createHold(label, { timeoutMs = 20000 } = {}) {
  let arrivals = 0;
  let released = false;
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  return {
    get arrivals() {
      return arrivals;
    },
    release() {
      released = true;
      open();
    },
    async pass() {
      arrivals += 1;
      if (released) return;
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ConcurrencyTimeoutError(`hold ${label} never released`, timeoutMs)), timeoutMs);
        timer.unref?.();
      });
      try {
        await Promise.race([gate, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Number of backends currently waiting for a row lock held by another transaction. */
async function rowLockWaiters(prisma) {
  const [row] = await prisma.$queryRaw`
    SELECT count(*)::int AS waiting
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND pid <> pg_backend_pid()
      AND wait_event_type = 'Lock'
      AND wait_event IN ('transactionid', 'tuple')`;
  return row.waiting;
}

/** Number of backends currently waiting for an advisory lock (e.g. the request-id lock). */
async function advisoryLockWaiters(prisma) {
  const [row] = await prisma.$queryRaw`
    SELECT count(*)::int AS waiting
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND pid <> pg_backend_pid()
      AND wait_event_type = 'Lock'
      AND wait_event = 'advisory'`;
  return row.waiting;
}

/** Client whose `model.operation` calls first await `before(args)`; everything else is untouched. */
function withHook(client, model, operation, before) {
  return client.$extends({
    query: {
      [model]: {
        async [operation]({ args, query }) {
          await before(args);
          return query(args);
        },
      },
    },
  });
}

module.exports = { ConcurrencyTimeoutError, waitUntil, createHold, rowLockWaiters, advisoryLockWaiters, withHook };

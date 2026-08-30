const assert = require("node:assert/strict");
const test = require("node:test");
require("ts-node/register/transpile-only");

const { IdempotentOperationType } = require("@prisma/client");
const {
  runIdempotent,
} = require("../src/common/idempotency/idempotency.util.ts");

class FakeDatabase {
  constructor() {
    this.records = new Map();
    this.lockTails = new Map();
  }

  async transaction(callback) {
    let releaseLock;
    const tx = {
      $queryRaw: async (_query, requestId) => {
        releaseLock = await this.acquireLock(requestId);
        return [{ locked: 1 }];
      },
      idempotencyRecord: {
        findUnique: async ({ where }) =>
          this.records.get(where.requestId) ?? null,
        create: async ({ data }) => {
          const record = { ...data, response: null };
          this.records.set(data.requestId, record);
          return record;
        },
        update: async ({ where, data }) => {
          const record = this.records.get(where.requestId);
          const updated = { ...record, ...data };
          this.records.set(where.requestId, updated);
          return updated;
        },
      },
    };

    try {
      return await callback(tx);
    } finally {
      releaseLock?.();
    }
  }

  async acquireLock(requestId) {
    const previous = this.lockTails.get(requestId) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.lockTails.set(requestId, tail);
    await previous;

    return () => {
      release();
      if (this.lockTails.get(requestId) === tail) {
        this.lockTails.delete(requestId);
      }
    };
  }
}

function execute(db, operation, requestId, callback) {
  return db.transaction((tx) =>
    runIdempotent(tx, operation, requestId, callback),
  );
}

test("first request reserves its requestId, runs once, and stores the response", async () => {
  const db = new FakeDatabase();
  let executions = 0;

  const response = await execute(
    db,
    IdempotentOperationType.ISSUE_ITEMS,
    "issue-first",
    async () => {
      executions += 1;
      return { issuedItemsCount: 1, totalIssuedQuantity: 5 };
    },
  );

  assert.equal(executions, 1);
  assert.deepEqual(response, { issuedItemsCount: 1, totalIssuedQuantity: 5 });
  assert.deepEqual(db.records.get("issue-first").response, response);
});

test("sequential issue replay returns the stored response without changing stock or movements twice", async () => {
  const db = new FakeDatabase();
  const state = { stock: 20, issueItems: 0, movements: 0 };
  const issue = () =>
    execute(
      db,
      IdempotentOperationType.ISSUE_ITEMS,
      "issue-replay",
      async () => {
        state.stock -= 5;
        state.issueItems += 1;
        state.movements += 1;
        return {
          sessionId: "session-1",
          issuedItemsCount: 1,
          totalIssuedQuantity: 5,
        };
      },
    );

  const first = await issue();
  const replay = await issue();

  assert.deepEqual(replay, first);
  assert.deepEqual(state, { stock: 15, issueItems: 1, movements: 1 });
  assert.equal(db.records.size, 1);
});

test("payment replay does not duplicate payment or ledger effects", async () => {
  const db = new FakeDatabase();
  const state = { balance: 30, payments: 0, ledgerEntries: 0 };
  const pay = () =>
    execute(
      db,
      IdempotentOperationType.PAYMENT_CREATE,
      "payment-replay",
      async () => {
        state.balance -= 10;
        state.payments += 1;
        state.ledgerEntries += 1;
        return { payment: { id: "payment-1", amount: 10 }, vendorBalance: 20 };
      },
    );

  const first = await pay();
  const replay = await pay();

  assert.deepEqual(replay, first);
  assert.deepEqual(state, { balance: 20, payments: 1, ledgerEntries: 1 });
  assert.equal(db.records.size, 1);
});

test("concurrent duplicate requests wait for and return one committed business result", async () => {
  const db = new FakeDatabase();
  const state = { stock: 20, issueItems: 0, movements: 0 };
  let executions = 0;
  const issue = () =>
    execute(
      db,
      IdempotentOperationType.ISSUE_ITEMS,
      "issue-concurrent",
      async () => {
        executions += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        state.stock -= 5;
        state.issueItems += 1;
        state.movements += 1;
        return {
          sessionId: "session-2",
          issuedItemsCount: 1,
          totalIssuedQuantity: 5,
        };
      },
    );

  const [first, concurrentReplay] = await Promise.all([issue(), issue()]);

  assert.deepEqual(concurrentReplay, first);
  assert.equal(executions, 1);
  assert.deepEqual(state, { stock: 15, issueItems: 1, movements: 1 });
  assert.equal(db.records.size, 1);
});

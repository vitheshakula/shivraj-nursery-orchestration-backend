const assert = require("node:assert/strict");
const test = require("node:test");
require("ts-node/register/transpile-only");

const { IdempotentOperationType } = require("@prisma/client");
const {
  runIdempotent,
  canonicalPayloadHash,
  readRequireRequestId,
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

function execute(db, operation, requestId, callback, actorId = "user-1", intent = {}) {
  return db.transaction((tx) =>
    runIdempotent(tx, { operation, requestId, actorId, intent }, callback),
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

// --- identity and configuration (no database) -------------------------------------------------

test("T13 canonical hashing ignores object key order but keeps array order and distinguishes null from omitted", () => {
  const op = IdempotentOperationType.ISSUE_ITEMS;
  const hash = (intent, operation = op) => canonicalPayloadHash(operation, intent);
  assert.match(hash({ a: 1 }), /^[0-9a-f]{64}$/);
  assert.equal(hash({ a: 1, b: { c: 2, d: [1, 2] } }), hash({ b: { d: [1, 2], c: 2 }, a: 1 }));
  assert.notEqual(hash({ items: [1, 2] }), hash({ items: [2, 1] }));
  assert.notEqual(hash({ a: 1, b: null }), hash({ a: 1 }));
  assert.equal(hash({ a: 1, b: undefined }), hash({ a: 1 }));
  assert.notEqual(hash({ a: 1 }), hash({ a: "1" }));
  assert.notEqual(hash({ a: 1 }), hash({ a: 2 }));
  assert.notEqual(hash({ a: "x " }), hash({ a: "x" }), "strings are never trimmed");
  assert.notEqual(hash({ a: 1 }), hash({ a: 1 }, IdempotentOperationType.RETURN_ITEMS));
});

test("T14 the strict request-id switch defaults to off and rejects invalid values", () => {
  assert.equal(readRequireRequestId({}), false);
  assert.equal(readRequireRequestId({ IDEMPOTENCY_REQUIRE_REQUEST_ID: "" }), false);
  assert.equal(readRequireRequestId({ IDEMPOTENCY_REQUIRE_REQUEST_ID: "false" }), false);
  assert.equal(readRequireRequestId({ IDEMPOTENCY_REQUIRE_REQUEST_ID: "true" }), true);
  assert.equal(readRequireRequestId({ IDEMPOTENCY_REQUIRE_REQUEST_ID: " TRUE " }), true);
  for (const bad of ["yes", "1", "0", "enabled"]) {
    assert.throws(() => readRequireRequestId({ IDEMPOTENCY_REQUIRE_REQUEST_ID: bad }), /IDEMPOTENCY_REQUIRE_REQUEST_ID/);
  }
});

test("a request id reused with a different operation, actor or intent is rejected and runs nothing", async () => {
  const db = new FakeDatabase();
  const run = (operation, actorId, intent) => {
    let executed = false;
    return execute(db, operation, "shared", async () => ((executed = true), { secret: "original" }), actorId, intent).then(
      (value) => ({ value, executed }),
      (error) => ({ error, executed }),
    );
  };
  const issue = IdempotentOperationType.ISSUE_ITEMS;
  assert.equal((await run(issue, "u1", { n: 1 })).executed, true);
  assert.deepEqual((await run(issue, "u1", { n: 1 })).value, { secret: "original" });
  for (const attempt of [
    await run(IdempotentOperationType.RETURN_ITEMS, "u1", { n: 1 }),
    await run(issue, "u2", { n: 1 }),
    await run(issue, "u1", { n: 2 }),
  ]) {
    assert.equal(attempt.executed, false);
    assert.equal(attempt.error.code, "REQUEST_ID_REUSED");
    assert.equal(attempt.error.getStatus(), 409);
    assert.ok(!JSON.stringify(attempt.error.getResponse()).includes("original"));
  }
});

test("T15 request id validation accepts existing generated ids and rejects unusable ones", async () => {
  require("reflect-metadata");
  const { validate } = require("class-validator");
  const { plainToInstance } = require("class-transformer");
  const dtos = [
    ["sessions/dto/issue-items.dto.ts", "IssueItemsDto", { items: [{ plantId: "p", quantity: 1 }] }],
    ["sessions/dto/return-items.dto.ts", "ReturnItemsDto", { items: [{ plantId: "p", quantity: 1, condition: "GOOD" }] }],
    ["sessions/dto/close-session.dto.ts", "CloseSessionDto", {}],
    ["sessions/dto/start-session.dto.ts", "StartSessionDto", { vendorId: "v" }],
    ["payments/dto/create-payment.dto.ts", "CreatePaymentDto", { vendorId: "v", amount: 5, mode: "CASH" }],
    ["plants/dto/adjust-stock.dto.ts", "AdjustStockDto", { quantity: 1, reason: "r" }],
    ["plants/dto/stock-count.dto.ts", "StockCountDto", { countedQuantity: 1, expectedStock: 1 }],
  ];
  const options = { whitelist: true, forbidNonWhitelisted: true };
  for (const [file, name, base] of dtos) {
    const Dto = require(`../src/modules/${file}`)[name];
    const ok = async (requestId) => (await validate(plainToInstance(Dto, { ...base, requestId }), options)).length === 0;
    for (const good of ["1765543210123456-2847561234", "3f2b8c1e-9d4a-4c7e-8a55-0e1f2a3b4c5d", "a".repeat(128), "op:1.2_3-x"]) {
      assert.ok(await ok(good), `${name} must accept ${good}`);
    }
    for (const bad of ["", "   ", "a".repeat(129), "has space", "slash/inside", "ünï", "line\nbreak", 42]) {
      assert.ok(!(await ok(bad)), `${name} must reject ${JSON.stringify(bad)}`);
    }
    if (name !== "StockCountDto") assert.ok(await ok(undefined), `${name} keeps requestId optional`);
    else assert.ok(!(await ok(undefined)), "stock count requires a request id");
  }
});

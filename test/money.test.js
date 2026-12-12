// Exact money: parsing, DTO validation, response mapping and FIFO lot allocation (no database).
const assert = require("node:assert/strict");
const test = require("node:test");
require("reflect-metadata");
require("ts-node/register/transpile-only");

const { Prisma } = require("@prisma/client");
const { validate } = require("class-validator");
const { plainToInstance } = require("class-transformer");
const money = require("../src/common/money/money.ts");
const lots = require("../src/common/money/lots.ts");

const D = (value) => new Prisma.Decimal(value);

test("parseMoney accepts JSON numbers and plain decimal strings with at most two decimals", () => {
  for (const [input, expected] of [
    [0, "0"],
    [25, "25"],
    [25.5, "25.5"],
    ["25.50", "25.5"],
    ["0.10", "0.1"],
    ["007.5", "7.5"],
    [99999.99, "99999.99"],
    ["10.500", "10.5"], // trailing zeros are not meaningful decimals
    [1e2, "100"], // a JSON numeric literal 1e2 is already the number 100 when the DTO sees it
  ]) {
    assert.equal(money.parseMoney(input)?.toString(), expected, `parse ${JSON.stringify(input)}`);
  }
});

test("parseMoney rejects empty, blank, boolean, non-finite, malformed, exponent and over-precise input", () => {
  for (const bad of [
    "",
    " ",
    "  1",
    "1 ",
    true,
    false,
    null,
    undefined,
    NaN,
    Infinity,
    -Infinity,
    "NaN",
    "Infinity",
    "1e2",
    "1E2",
    "0x10",
    "abc",
    "1,000",
    ".5",
    "5.",
    "1.234",
    "10.005",
    10.005,
    0.1 + 0.2,
    1e-7,
    {},
    [],
  ]) {
    assert.equal(money.parseMoney(bad), undefined, `must reject ${JSON.stringify(bad)}`);
  }
});

test("moneyToNumber keeps null, yields JSON numbers and never a string", () => {
  assert.equal(money.moneyToNumber(null), null);
  assert.equal(money.moneyToNumber(D("25.50")), 25.5);
  assert.equal(money.moneyToNumber(D("9999999999.99")), 9999999999.99);
  assert.equal(JSON.stringify({ a: money.moneyToNumber(D("0.30")) }), '{"a":0.3}');
  const row = money.mapMoney({ id: "x", balance: D("12.34"), retail: null, name: "n" }, "balance", "retail");
  assert.deepEqual(row, { id: "x", balance: 12.34, retail: null, name: "n" });
});

test("exact decimal arithmetic where floats fail", () => {
  assert.notEqual(0.1 + 0.2, 0.3);
  assert.equal(D("0.1").plus("0.2").equals("0.3"), true);
  assert.equal(D("0.3").minus("0.1").gte("0.2"), true);
});

async function violations(Dto, payload) {
  const instance = plainToInstance(Dto, payload);
  return (await validate(instance, { whitelist: true, forbidNonWhitelisted: true })).map((e) => e.property);
}

test("payment amount DTO enforces the approved range and precision", async () => {
  const { CreatePaymentDto } = require("../src/modules/payments/dto/create-payment.dto.ts");
  const base = { vendorId: "v", mode: "CASH" };
  for (const ok of [0.01, "0.01", 100, "100.50", 9999999999.99, "9999999999.99"]) {
    assert.deepEqual(await violations(CreatePaymentDto, { ...base, amount: ok }), [], `accept ${ok}`);
  }
  for (const bad of [0, "0", "0.00", 0.005, 0.001, "1.234", "", " ", null, undefined, true, "1e2", "abc", -1, 10000000000, "10000000000"]) {
    assert.deepEqual(await violations(CreatePaymentDto, { ...base, amount: bad }), ["amount"], `reject ${JSON.stringify(bad)}`);
  }
});

test("plant price DTOs enforce range and precision, never coerce blanks to zero, and keep retailPrice nullable", async () => {
  const { CreatePlantDto } = require("../src/modules/plants/dto/create-plant.dto.ts");
  const { UpdatePlantDto } = require("../src/modules/plants/dto/update-plant.dto.ts");
  const base = { name: "Rose", categoryId: "5b0f0b66-0f7e-4b3c-9d3a-1a2b3c4d5e6f" };
  for (const ok of [0, "0", 25, "25.50", 99999.99]) {
    assert.deepEqual(await violations(CreatePlantDto, { ...base, vendorPrice: ok }), [], `accept vendorPrice ${ok}`);
  }
  for (const bad of ["", " ", null, undefined, true, -0.01, 100000, "100000", "1.005", 1.005, "1e2", "abc"]) {
    assert.deepEqual(await violations(CreatePlantDto, { ...base, vendorPrice: bad }), ["vendorPrice"], `reject vendorPrice ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(await violations(CreatePlantDto, { ...base, vendorPrice: 5 }), []); // retail omitted
  assert.deepEqual(await violations(CreatePlantDto, { ...base, vendorPrice: 5, retailPrice: 12.5 }), []);
  for (const bad of ["", true, -1, 100000, "1.234"]) {
    assert.deepEqual(await violations(CreatePlantDto, { ...base, vendorPrice: 5, retailPrice: bad }), ["retailPrice"], `reject retailPrice ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(await violations(UpdatePlantDto, { retailPrice: null }), [], "update may clear retailPrice");
  assert.deepEqual(await violations(UpdatePlantDto, { vendorPrice: null }), [], "null vendorPrice is treated as omitted by the existing optional rule");
  assert.deepEqual(await violations(UpdatePlantDto, { vendorPrice: "" }), ["vendorPrice"]);
  assert.deepEqual(await violations(UpdatePlantDto, { vendorPrice: "2.999" }), ["vendorPrice"]);
});

test("issue and return quantities are limited to 1..100000 per line", async () => {
  const { IssueItemsDto } = require("../src/modules/sessions/dto/issue-items.dto.ts");
  const { ReturnItemsDto } = require("../src/modules/sessions/dto/return-items.dto.ts");
  const nested = async (Dto, quantity, extra = {}) => {
    const instance = plainToInstance(Dto, { items: [{ plantId: "p", quantity, ...extra }] });
    const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
    return errors.length === 0;
  };
  assert.equal(await nested(IssueItemsDto, 1), true);
  assert.equal(await nested(IssueItemsDto, 100000), true);
  assert.equal(await nested(IssueItemsDto, 100001), false);
  assert.equal(await nested(IssueItemsDto, 0), false);
  assert.equal(await nested(ReturnItemsDto, 100000, { condition: "GOOD" }), true);
  assert.equal(await nested(ReturnItemsDto, 100001, { condition: "GOOD" }), false);
});

// ---- FIFO allocation -------------------------------------------------------------------------

const lot = (lotSeq, quantity, price) => ({ lotSeq, quantity, unitPrice: price === null ? null : D(price) });

test("FIFO: 10 at 25 then 10 at 30, 12 returned, bills 8 at 30 = 240", () => {
  const line = lots.summarizePlantLine([lot(1, 10, 25), lot(2, 10, 30)], 12);
  assert.equal(line.sold, 8);
  assert.equal(line.total.toFixed(2), "240.00");
  assert.equal(line.unitPriceBasis, "SINGLE");
  assert.equal(line.unitPrice.toFixed(2), "30.00");
  assert.deepEqual(
    line.priceBreakdown.map((b) => [b.unitPrice.toFixed(2), b.quantity, b.total.toFixed(2)]),
    [["30.00", 8, "240.00"]],
  );
});

test("FIFO: lot order comes from lotSeq, not from input order or timestamps", () => {
  const shuffled = [lot(2, 10, 30), lot(1, 10, 25)];
  assert.equal(lots.summarizePlantLine(shuffled, 12).total.toFixed(2), "240.00");
});

test("FIFO: partial returns are cumulative, so repeated returns equal one combined return", () => {
  const data = [lot(1, 10, 25), lot(2, 10, 30)];
  for (const returned of [0, 4, 8, 10, 12, 20]) {
    const expected = D(25).times(Math.max(10 - returned, 0)).plus(D(30).times(returned <= 10 ? 10 : 20 - returned));
    assert.equal(lots.summarizePlantLine(data, returned).total.toFixed(2), expected.toFixed(2), `returned ${returned}`);
  }
});

test("FIFO: mixed remaining prices produce an average for display and an exact breakdown for money", () => {
  const line = lots.summarizePlantLine([lot(1, 10, 25), lot(2, 10, 30)], 4);
  assert.equal(line.total.toFixed(2), "450.00"); // 6 x 25 + 10 x 30
  assert.equal(line.unitPriceBasis, "AVERAGE");
  assert.equal(line.unitPrice.toFixed(2), "28.13"); // 450 / 16 = 28.125, half-up
  assert.deepEqual(
    line.priceBreakdown.map((b) => [b.unitPrice.toFixed(2), b.quantity, b.total.toFixed(2)]),
    [["25.00", 6, "150.00"], ["30.00", 10, "300.00"]],
  );
});

test("FIFO: unknown legacy prices stay unknown and are never filled in", () => {
  const unsold = lots.summarizePlantLine([lot(1, 10, null)], 0);
  assert.equal(unsold.total, null);
  assert.equal(unsold.unitPrice, null);
  assert.equal(unsold.unitPriceBasis, "UNKNOWN");
  assert.deepEqual(unsold.priceBreakdown.map((b) => [b.unitPrice, b.quantity, b.total]), [[null, 10, null]]);

  // Returned units consume the oldest lots first, so a fully returned unknown lot leaves a knowable bill.
  const known = lots.summarizePlantLine([lot(1, 10, null), lot(2, 5, 30)], 10);
  assert.equal(known.total.toFixed(2), "150.00");
  assert.equal(known.unitPriceBasis, "SINGLE");

  const partial = lots.summarizePlantLine([lot(1, 10, null), lot(2, 5, 30)], 3);
  assert.equal(partial.total, null, "no partial bill");
});

test("FIFO: over-return is flagged, never clamped or billed", () => {
  const line = lots.summarizePlantLine([lot(1, 5, 25)], 7);
  assert.equal(line.sold, -2);
  assert.equal(line.total, null);
  assert.equal(line.overReturn, true);
  const stranger = lots.summarizePlantLine([], 3);
  assert.equal(stranger.sold, -3);
  assert.equal(stranger.overReturn, true);
});

test("session totals are null as soon as any line is unknown, and exact otherwise", () => {
  const lines = [
    lots.summarizePlantLine([lot(1, 3, "0.10")], 0),
    lots.summarizePlantLine([lot(2, 3, "0.20")], 0),
  ];
  assert.equal(lots.sumLineTotals(lines).toFixed(2), "0.90");
  const unknown = lots.summarizePlantLine([lot(3, 1, null)], 0);
  assert.equal(lots.sumLineTotals([...lines, unknown]), null);
});

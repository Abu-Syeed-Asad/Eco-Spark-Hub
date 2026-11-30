import assert from "node:assert/strict";
import { test } from "node:test";
import {
  calculateCommission,
  formatPoisha,
  parseCommissionRateToBps,
  parseBdtToPoisha,
} from "../src/app/modules/wallet/wallet.money";

test("BDT amounts convert to integer poisha without floating-point arithmetic", () => {
  assert.equal(parseBdtToPoisha("0.01"), 1n);
  assert.equal(parseBdtToPoisha("10"), 1000n);
  assert.equal(parseBdtToPoisha("1000.5"), 100050n);
  assert.equal(formatPoisha(parseBdtToPoisha("1000.5")), "1000.50");
});

test("BDT parsing rejects malformed or over-precision values", () => {
  for (const amount of ["-1", "01", "1.001", "1e3", ""]) {
    assert.throws(() => parseBdtToPoisha(amount));
  }
});

test("cash-out commission uses half-up rounding to the nearest poisha", () => {
  assert.equal(calculateCommission(100_000n, 500), 5_000n);
  assert.equal(calculateCommission(1_001n, 500), 50n);
  assert.equal(calculateCommission(1n, 5_000), 1n);
  assert.equal(calculateCommission(1n, 4_999), 0n);
});

test("commission rejects invalid rates and negative amounts", () => {
  assert.throws(() => calculateCommission(-1n, 500));
  assert.throws(() => calculateCommission(100n, 10_001));
  assert.throws(() => calculateCommission(100n, 1.5));
});

test("commission percentages convert to basis points precisely at two decimal places", () => {
  assert.equal(parseCommissionRateToBps(0.29), 29);
  assert.equal(parseCommissionRateToBps(5), 500);
  assert.equal(parseCommissionRateToBps(100), 10_000);
  assert.equal(parseCommissionRateToBps(5.001), null);
  assert.equal(parseCommissionRateToBps(-1), null);
});

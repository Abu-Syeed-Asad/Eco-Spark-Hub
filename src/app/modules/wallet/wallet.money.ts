import status from "http-status";
import { AppError } from "../../error/errorHelpler/AppError.js";

export const BDT_CURRENCY = "BDT";
export const BASIS_POINTS = 10_000n;
const MAX_POSTGRES_BIGINT = 9_223_372_036_854_775_807n;

export function parseBdtToPoisha(value: string): bigint {
  const normalized = value.trim();
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(normalized);
  const whole = match?.[1];
  if (!match || whole === undefined) {
    throw new Error("Enter a valid BDT amount with up to two decimal places.");
  }

  const wholeTaka = BigInt(whole);
  const poisha = BigInt((match[2] ?? "").padEnd(2, "0") || "0");
  const amount = wholeTaka * 100n + poisha;
  if (amount > MAX_POSTGRES_BIGINT) {
    throw new AppError(status.BAD_REQUEST, "Amount exceeds the supported BDT range.");
  }
  return amount;
}

export function formatPoisha(value: bigint): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const taka = absolute / 100n;
  const poisha = (absolute % 100n).toString().padStart(2, "0");
  return `${negative ? "-" : ""}${taka}.${poisha}`;
}

export function calculateCommission(
  grossAmountPoisha: bigint,
  rateBps: number,
): bigint {
  if (grossAmountPoisha < 0n || !Number.isInteger(rateBps) || rateBps < 0 || rateBps > 10_000) {
    throw new Error("Invalid amount or commission rate.");
  }

  return (grossAmountPoisha * BigInt(rateBps) + BASIS_POINTS / 2n) / BASIS_POINTS;
}

export function parseCommissionRateToBps(ratePercent: number): number | null {
  if (!Number.isFinite(ratePercent) || ratePercent < 0 || ratePercent > 100) {
    return null;
  }
  const scaled = ratePercent * 100;
  const basisPoints = Math.round(scaled);
  return Math.abs(scaled - basisPoints) <= 1e-8 ? basisPoints : null;
}

import { z } from "zod";

const idempotencyKey = z.string().uuid("A valid idempotency key is required.");
const amountBdt = z
  .string()
  .trim()
  .regex(/^(0|[1-9]\d*)(?:\.\d{1,2})?$/, "Enter an amount with up to two decimal places.")
  .refine((value) => value !== "0" && value !== "0.0" && value !== "0.00", {
    message: "Amount must be greater than zero.",
  });

export const cashInSchema = z.object({
  amountBdt,
  idempotencyKey,
  channel: z.enum(["CARD", "MOBILE_BANKING"]).default("CARD"),
});

const BD_MOBILE_WALLET_METHODS = new Set(["BKASH", "NAGAD", "ROCKET"]);

/** Normalizes a Bangladeshi mobile wallet number to 11-digit `01XXXXXXXXX` format, or returns null if invalid. */
export const normalizeBdMobileNumber = (value: string): string | null => {
  const compact = value.replace(/[\s-]+/g, "");
  const withoutCountryCode = compact.startsWith("+88")
    ? compact.slice(3)
    : compact.startsWith("88") && compact.length === 13
      ? compact.slice(2)
      : compact;
  return /^01[3-9]\d{8}$/.test(withoutCountryCode) ? withoutCountryCode : null;
};

export const cashOutSchema = z
  .object({
    amountBdt,
    idempotencyKey,
    payoutMethod: z.enum(["BKASH", "NAGAD", "ROCKET", "BANK_TRANSFER"]),
    payoutAccount: z.string().trim().min(5).max(120),
  })
  .superRefine((data, ctx) => {
    if (
      BD_MOBILE_WALLET_METHODS.has(data.payoutMethod) &&
      !normalizeBdMobileNumber(data.payoutAccount)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["payoutAccount"],
        message: `Enter a valid 11-digit Bangladeshi ${data.payoutMethod} number (e.g. 01712345678).`,
      });
    }
  });

export const commissionSettingsSchema = z.object({
  commissionRatePercent: z.number().finite().min(0).max(100),
  minimumCashOutBdt: amountBdt,
  maximumCashOutBdt: amountBdt,
  paidPostFeeBdt: z
    .string()
    .trim()
    .regex(/^(0|[1-9]\d*)(?:\.\d{1,2})?$/, "Enter an amount with up to two decimal places."),
});

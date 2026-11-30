import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { prisma } from "../src/app/lib/prisma";
import { stripe } from "../src/app/config/stripe.config";
import {
  CashOutStatus,
  CompanyAccountTransactionType,
  ROLE,
  WalletCashInStatus,
  WalletTransactionStatus,
} from "../src/generated/prisma/enums";
import { walletService } from "../src/app/modules/wallet/wallet.service";
import {
  createBkashPayoutProvider,
  payoutProvider,
  PayoutProviderError,
} from "../src/app/modules/wallet/payout.provider";
import {
  cashOutSchema,
  normalizeBdMobileNumber,
} from "../src/app/modules/wallet/wallet.zodSchema";

const restores: Array<() => void> = [];
function stub<T extends object, K extends keyof T>(
  target: T,
  key: K,
  implementation: (...args: any[]) => any,
) {
  const original = target[key];
  const fn = mock.fn(implementation);
  target[key] = fn as T[K];
  restores.push(() => {
    target[key] = original;
  });
  return fn;
}
function restore() {
  restores.splice(0).reverse().forEach((reset) => reset());
}
function transaction() {
  stub(prisma, "$transaction", async (callback: (tx: typeof prisma) => unknown) =>
    callback(prisma),
  );
}

const user = { userId: "wallet-owner", email: "owner@example.com", role: ROLE.USER };
const wallet = {
  id: "wallet-1",
  userId: user.userId,
  availableBalance: 100_000n,
  reservedBalance: 0n,
};
const settings = {
  id: 1,
  commissionRateBps: 500,
  minimumCashOutPoisha: 1_000n,
  maximumCashOutPoisha: 1_000_000n,
  paidPostFeePoisha: 1_000n,
  updatedBy: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

function mockCashOutDatabase(balancePoisha = 100_000n) {
  let availableBalance = balancePoisha;
  let reservedBalance = 0n;
  let companyBalance = 0n;
  transaction();
  stub(prisma.wallet, "upsert", async () => wallet);
  stub(prisma.walletCommissionSetting, "upsert", async () => settings);
  stub(prisma.cashOutRequest, "findUnique", async () => null);
  const createRequest = stub(prisma.cashOutRequest, "create", async ({ data }: any) => ({
    id: "cashout-1",
    userId: data.userId,
    walletId: data.walletId,
    grossAmount: data.grossAmount,
    commissionRateBps: data.commissionRateBps,
    commissionAmount: data.commissionAmount,
    netPayoutAmount: data.netPayoutAmount,
    payoutMethod: data.payoutMethod,
    payoutAccountCiphertext: data.payoutAccountCiphertext,
    payoutAccountLast4: data.payoutAccountLast4,
    status: CashOutStatus.PENDING,
    failureReason: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  }));
  const createLedger = stub(prisma.walletTransaction, "create", async ({ data }: any) => data);
  stub(prisma.companyAccount, "upsert", async () => ({ id: 1 }));
  stub(prisma.companyAccountTransaction, "findUnique", async () => null);
  const createCompanyLedger = stub(
    prisma.companyAccountTransaction,
    "create",
    async ({ data }: any) => data,
  );
  stub(prisma, "$queryRaw", async (query: TemplateStringsArray, ...values: bigint[]) => {
    if (query[0]?.includes('"company_accounts"')) {
      const amount = values[0]!;
      const previousBalance = companyBalance;
      companyBalance += amount;
      return [{ previousBalance, newBalance: companyBalance }];
    }
    const [amount, reserveDelta] = values;
    if (availableBalance < amount!) return [];
    const previousBalance = availableBalance;
    availableBalance -= amount!;
    reservedBalance += reserveDelta!;
    return [{ previousBalance, newBalance: availableBalance }];
  });
  return {
    createRequest,
    createLedger,
    createCompanyLedger,
    get companyBalance() {
      return companyBalance;
    },
    get availableBalance() {
      return availableBalance;
    },
    get reservedBalance() {
      return reservedBalance;
    },
  };
}

test("cash-out reserves gross amount, calculates 5% commission, and exposes only masked destination", async () => {
  const database = mockCashOutDatabase();
  try {
    const result = await walletService.createCashOut(
      user,
      100_000n,
      "BKASH",
      "01712345678",
      "cash-out-key-1",
    );
    assert.equal(result.grossAmount, "1000.00");
    assert.equal(result.commissionAmount, "50.00");
    assert.equal(result.netPayoutAmount, "950.00");
    assert.equal(result.payoutAccountLast4, "5678");
    assert.equal("payoutAccountCiphertext" in result, false);
    assert.equal(database.availableBalance, 0n);
    assert.equal(database.reservedBalance, 100_000n);
    assert.equal(database.companyBalance, 5_000n);
    assert.equal(database.createCompanyLedger.mock.calls[0]?.arguments[0].data.transactionType, CompanyAccountTransactionType.CASH_OUT_COMMISSION);
    assert.equal(database.createLedger.mock.calls[0]?.arguments[0].data.status, WalletTransactionStatus.PENDING);
  } finally {
    restore();
  }
});

test("cash-out with insufficient funds does not create a request or ledger entry", async () => {
  const database = mockCashOutDatabase(50_000n);
  try {
    await assert.rejects(
      walletService.createCashOut(user, 100_000n, "NAGAD", "01812345678", "cash-out-key-2"),
      /Insufficient wallet balance/,
    );
    assert.equal(database.createRequest.mock.callCount(), 0);
    assert.equal(database.createLedger.mock.callCount(), 0);
    assert.equal(database.availableBalance, 50_000n);
    assert.equal(database.reservedBalance, 0n);
  } finally {
    restore();
  }
});

test("concurrent cash-out requests cannot reserve more than the available wallet balance", async () => {
  const database = mockCashOutDatabase();
  try {
    const results = await Promise.allSettled([
      walletService.createCashOut(user, 80_000n, "BKASH", "01712345678", "concurrent-key-1"),
      walletService.createCashOut(user, 80_000n, "NAGAD", "01812345678", "concurrent-key-2"),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.filter((result) => result.status === "rejected").length, 1);
    assert.equal(database.availableBalance, 20_000n);
    assert.equal(database.reservedBalance, 80_000n);
    assert.equal(database.createLedger.mock.callCount(), 1);
  } finally {
    restore();
  }
});

test("canceling a pending cash-out refunds its reservation exactly once", async () => {
  transaction();
  let availableBalance = 20_000n;
  let reservedBalance = 80_000n;
  let stillPending = true;
  stub(prisma.cashOutRequest, "findFirst", async () => ({
    id: "cashout-cancel",
    userId: user.userId,
    walletId: wallet.id,
    grossAmount: 80_000n,
    commissionAmount: 4_000n,
    status: CashOutStatus.PENDING,
  }));
  stub(prisma.cashOutRequest, "updateMany", async () => {
    if (!stillPending) return { count: 0 };
    stillPending = false;
    return { count: 1 };
  });
  const updateLedger = stub(prisma.walletTransaction, "updateMany", async () => ({ count: 1 }));
  const refundLedger = stub(prisma.walletTransaction, "create", async ({ data }: any) => data);
  let companyBalance = 4_000n;
  stub(prisma.companyAccountTransaction, "findUnique", async () => null);
  stub(prisma.companyAccount, "upsert", async () => ({ id: 1 }));
  const createCompanyLedger = stub(prisma.companyAccountTransaction, "create", async ({ data }: any) => data);
  const walletUpdate = stub(prisma, "$queryRaw", async (query: TemplateStringsArray, ...values: any[]) => {
    if (query[0]?.includes('"company_accounts"')) {
      const amount = values[0] as bigint;
      const previousBalance = companyBalance;
      companyBalance -= amount;
      return [{ previousBalance, newBalance: companyBalance }];
    }
    const [amount, reserveDelta] = values as [bigint, bigint];
    const previousBalance = availableBalance;
    availableBalance += amount;
    reservedBalance += reserveDelta;
    return [{ previousBalance, newBalance: availableBalance }];
  });
  try {
    const result = await walletService.cancelCashOut(user, "cashout-cancel", "Changed my mind");
    assert.equal(result.status, CashOutStatus.CANCELLED);
    await assert.rejects(walletService.cancelCashOut(user, "cashout-cancel", "Changed my mind"), /already processed/);
    assert.equal(availableBalance, 100_000n);
    assert.equal(reservedBalance, 0n);
    assert.equal(refundLedger.mock.callCount(), 1);
    assert.equal(updateLedger.mock.callCount(), 1);
    assert.equal(walletUpdate.mock.callCount(), 2);
    assert.equal(companyBalance, 0n);
    assert.equal(createCompanyLedger.mock.calls[0]?.arguments[0].data.transactionType, CompanyAccountTransactionType.COMMISSION_REVERSAL);
    assert.equal(createCompanyLedger.mock.calls[0]?.arguments[0].data.description.includes("Changed my mind"), true);
  } finally {
    restore();
  }
});

test("admin rejection refunds the user and reverses the provisional commission with an audit reason", async () => {
  transaction();
  let availableBalance = 20_000n;
  let reservedBalance = 80_000n;
  let companyBalance = 4_000n;
  stub(prisma.cashOutRequest, "findFirst", async () => ({
    id: "cashout-reject",
    userId: user.userId,
    walletId: wallet.id,
    grossAmount: 80_000n,
    commissionAmount: 4_000n,
    status: CashOutStatus.PENDING,
  }));
  stub(prisma.cashOutRequest, "updateMany", async () => ({ count: 1 }));
  stub(prisma.walletTransaction, "updateMany", async () => ({ count: 1 }));
  const refundLedger = stub(prisma.walletTransaction, "create", async ({ data }: any) => data);
  stub(prisma.companyAccountTransaction, "findUnique", async () => null);
  stub(prisma.companyAccount, "upsert", async () => ({ id: 1 }));
  const companyLedger = stub(prisma.companyAccountTransaction, "create", async ({ data }: any) => data);
  stub(prisma.walletAdminAudit, "create", async ({ data }: any) => data);
  stub(prisma, "$queryRaw", async (query: TemplateStringsArray, ...values: bigint[]) => {
    if (query[0]?.includes('"company_accounts"')) {
      const amount = values[0]!;
      const previousBalance = companyBalance;
      companyBalance -= amount;
      return [{ previousBalance, newBalance: companyBalance }];
    }
    const [amount, reserveDelta] = values;
    const previousBalance = availableBalance;
    availableBalance += amount!;
    reservedBalance += reserveDelta!;
    return [{ previousBalance, newBalance: availableBalance }];
  });

  try {
    const result = await walletService.rejectCashOut(
      { ...user, userId: "admin-owner", role: ROLE.ADMIN },
      "cashout-reject",
      "Payout details could not be verified",
    );
    assert.equal(result.status, CashOutStatus.REJECTED);
    assert.equal(availableBalance, 100_000n);
    assert.equal(reservedBalance, 0n);
    assert.equal(companyBalance, 0n);
    assert.equal(refundLedger.mock.calls[0]?.arguments[0].data.amount, 80_000n);
    assert.equal(companyLedger.mock.calls[0]?.arguments[0].data.transactionType, CompanyAccountTransactionType.COMMISSION_REVERSAL);
    assert.equal(companyLedger.mock.calls[0]?.arguments[0].data.amountPoisha, 4_000n);
  } finally {
    restore();
  }
});

test("Stripe top-up retries reuse the cash-in and Stripe idempotency identifiers", async () => {
  stub(prisma.wallet, "upsert", async () => wallet);
  stub(prisma.walletCashIn, "upsert", async () => ({
    id: "cashin-idempotent",
    userId: user.userId,
    walletId: wallet.id,
    amount: 10_000n,
    status: WalletCashInStatus.PENDING,
    stripeCheckoutSessionId: null,
    createdAt: new Date(),
  }));
  stub(prisma.walletCashIn, "update", async ({ data }: any) => ({
    id: "cashin-idempotent",
    amount: 10_000n,
    status: WalletCashInStatus.PENDING,
    createdAt: new Date(),
    ...data,
  }));
  const createSession = stub(stripe.checkout.sessions, "create", async () => ({
    id: "cs-wallet-idempotent",
    url: "https://checkout.stripe.com/session",
  }));
  try {
    const first = await walletService.createCashIn(user, 10_000n, "cash-in-key");
    const retry = await walletService.createCashIn(user, 10_000n, "cash-in-key");
    assert.equal(first.cashIn.id, "cashin-idempotent");
    assert.equal(retry.cashIn.id, "cashin-idempotent");
    assert.equal(createSession.mock.callCount(), 2);
    assert.equal(
      createSession.mock.calls[0]?.arguments[1]?.idempotencyKey,
      "wallet-cashin-cashin-idempotent",
    );
    assert.equal(
      createSession.mock.calls[1]?.arguments[1]?.idempotencyKey,
      "wallet-cashin-cashin-idempotent",
    );
  } finally {
    restore();
  }
});

test("duplicate verified Stripe cash-in events credit a wallet only once", async () => {
  transaction();
  stub(prisma.walletCashIn, "findUnique", async () => ({
    id: "cashin-1",
    userId: user.userId,
    walletId: wallet.id,
    amount: 25_000n,
    status: WalletCashInStatus.PENDING,
  }));
  let availableBalance = 0n;
  let cashInPending = true;
  const updateRequest = stub(prisma.walletCashIn, "updateMany", async () => {
    if (!cashInPending) return { count: 0 };
    cashInPending = false;
    return { count: 1 };
  });
  const createLedger = stub(prisma.walletTransaction, "create", async ({ data }: any) => data);
  stub(prisma, "$queryRaw", async (_query: TemplateStringsArray, ...values: bigint[]) => {
    const amount = values[0]!;
    const previousBalance = availableBalance;
    availableBalance += amount;
    return [{ previousBalance, newBalance: availableBalance }];
  });
  const event = {
    id: "evt-wallet-1",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs-wallet-1",
        payment_status: "paid",
        currency: "bdt",
        amount_total: 25_000,
        metadata: { walletCashInId: "cashin-1", userId: user.userId },
      },
    },
  } as any;
  try {
    assert.deepEqual(await walletService.applyCashInStripeEvent(event), { handled: true });
    assert.deepEqual(await walletService.applyCashInStripeEvent(event), { handled: true });
    assert.equal(updateRequest.mock.callCount(), 2);
    assert.equal(createLedger.mock.callCount(), 1);
    assert.equal(availableBalance, 25_000n);
    assert.equal(createLedger.mock.calls[0]?.arguments[0].data.type, "CASH_IN");
  } finally {
    restore();
  }
});

test("cash-in webhook rejects amount, currency, or user mismatches before crediting", async () => {
  stub(prisma.walletCashIn, "findUnique", async () => ({
    id: "cashin-1",
    userId: user.userId,
    walletId: wallet.id,
    amount: 25_000n,
    status: WalletCashInStatus.PENDING,
  }));
  const event = {
    id: "evt-wallet-bad",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs-wallet-bad",
        payment_status: "paid",
        currency: "usd",
        amount_total: 25_000,
        metadata: { walletCashInId: "cashin-1", userId: user.userId },
      },
    },
  } as any;
  try {
    await assert.rejects(walletService.applyCashInStripeEvent(event), /verification failed/);
  } finally {
    restore();
  }
});

test("paid-post publishing fee is debited once using the configured amount", async () => {
  let availableBalance = 2_000n;
  stub(prisma.walletTransaction, "findUnique", async () => null);
  stub(prisma.walletCommissionSetting, "findUnique", async () => settings);
  stub(prisma.wallet, "upsert", async () => wallet);
  stub(prisma, "$queryRaw", async (_query: TemplateStringsArray, amount: bigint) => {
    if (availableBalance < amount) return [];
    const previousBalance = availableBalance;
    availableBalance -= amount;
    return [{ previousBalance, newBalance: availableBalance }];
  });
  const ledger = stub(prisma.walletTransaction, "create", async ({ data }: any) => data);
  try {
    const result = await walletService.chargePaidPostPublishingFee(prisma as any, user.userId, "post-1");
    assert.equal(availableBalance, 1_000n);
    assert.equal(result?.amount, 1_000n);
    assert.equal(result?.type, "POST_FEE");
    assert.equal(result?.idempotencyKey, "post-fee:post-1");
    assert.equal(ledger.mock.callCount(), 1);
  } finally {
    restore();
  }
});

test("an already charged post does not debit the wallet a second time", async () => {
  stub(prisma.walletTransaction, "findUnique", async () => ({ id: "existing-fee" }));
  const debit = stub(prisma, "$queryRaw", async () => {
    throw new Error("Unexpected duplicate debit");
  });
  try {
    const result = await walletService.chargePaidPostPublishingFee(prisma as any, user.userId, "post-1");
    assert.equal(result?.id, "existing-fee");
    assert.equal(debit.mock.callCount(), 0);
  } finally {
    restore();
  }
});

test("paid-post fee refuses insufficient balance without adding a ledger entry", async () => {
  stub(prisma.walletTransaction, "findUnique", async () => null);
  stub(prisma.walletCommissionSetting, "findUnique", async () => settings);
  stub(prisma.wallet, "upsert", async () => wallet);
  stub(prisma, "$queryRaw", async () => []);
  const ledger = stub(prisma.walletTransaction, "create", async ({ data }: any) => data);
  try {
    await assert.rejects(
      walletService.chargePaidPostPublishingFee(prisma as any, user.userId, "post-2"),
      /Insufficient wallet balance/,
    );
    assert.equal(ledger.mock.callCount(), 0);
  } finally {
    restore();
  }
});

test("company commission revenue is recorded only after a matching provider-confirmed payout", async () => {
  transaction();
  stub(prisma.cashOutRequest, "findUnique", async () => ({
    id: "cashout-confirmed",
    walletId: wallet.id,
    grossAmount: 100_000n,
    commissionRateBps: 500,
    commissionAmount: 5_000n,
    status: CashOutStatus.PROCESSING,
    providerReference: "provider-ref-1",
  }));
  const updateRequest = stub(prisma.cashOutRequest, "updateMany", async () => ({ count: 1 }));
  const releaseReservation = stub(prisma.wallet, "update", async ({ data }: any) => data);
  const recordCommission = stub(prisma.companyCommission, "create", async ({ data }: any) => data);
  const markLedger = stub(prisma.walletTransaction, "updateMany", async ({ data }: any) => data);
  stub(prisma.walletAdminAudit, "create", async ({ data }: any) => data);

  try {
    await assert.rejects(
      walletService.completeCashOutAfterProviderConfirmation("cashout-confirmed", "wrong-reference"),
      /no matching confirmed provider submission/,
    );
    assert.equal(updateRequest.mock.callCount(), 0);
    assert.equal(recordCommission.mock.callCount(), 0);
    await walletService.completeCashOutAfterProviderConfirmation("cashout-confirmed", "provider-ref-1");
    assert.deepEqual(recordCommission.mock.calls[0]?.arguments[0].data, {
      cashOutRequestId: "cashout-confirmed",
      grossAmount: 100_000n,
      commissionRateBps: 500,
      commissionAmount: 5_000n,
    });
    assert.equal(updateRequest.mock.callCount(), 1);
    assert.equal(releaseReservation.mock.callCount(), 1);
    assert.equal(markLedger.mock.calls[0]?.arguments[0].data.status, WalletTransactionStatus.COMPLETED);
  } finally {
    restore();
  }
});


test("cashOutSchema validates and normalizes Bangladeshi bKash numbers", () => {
  assert.equal(normalizeBdMobileNumber("01712345678"), "01712345678");
  assert.equal(normalizeBdMobileNumber("+8801712-345678"), "01712345678");
  assert.equal(normalizeBdMobileNumber("8801812345678"), "01812345678");
  assert.equal(normalizeBdMobileNumber("02712345678"), null);
  assert.equal(normalizeBdMobileNumber("0171234"), null);

  const valid = cashOutSchema.safeParse({
    amountBdt: "500.00",
    idempotencyKey: "11111111-1111-4111-8111-111111111111",
    payoutMethod: "BKASH",
    payoutAccount: "+88 01712-345678",
  });
  assert.equal(valid.success, true);

  const invalid = cashOutSchema.safeParse({
    amountBdt: "500.00",
    idempotencyKey: "11111111-1111-4111-8111-111111111111",
    payoutMethod: "BKASH",
    payoutAccount: "not-a-phone",
  });
  assert.equal(invalid.success, false);
});

test("bKash payout provider grants and caches token, submits B2C payout, and handles rejections", async () => {
  const unconfigured = createBkashPayoutProvider(() => ({}));
  assert.equal(unconfigured.isConfigured("BKASH"), false);

  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: urlStr, headers: (init?.headers ?? {}) as Record<string, string>, body });
    if (urlStr.endsWith("/tokenized/checkout/token/grant")) {
      return new Response(
        JSON.stringify({ statusCode: "0000", id_token: "bkash-token-1", expires_in: 3600 }),
        { status: 200 },
      );
    }
    if (body?.receiverMSISDN === "01999999999") {
      return new Response(
        JSON.stringify({ statusCode: "2029", statusMessage: "Insufficient merchant balance" }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        statusCode: "0000",
        trxID: "BKASH_TRX_123",
        transactionStatus: "Completed",
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const provider = createBkashPayoutProvider(
    () => ({
      BASE_URL: "https://tokenized.sandbox.bka.sh/v1.2.0-beta/",
      APP_KEY: "app-key",
      APP_SECRET: "app-secret",
      USERNAME: "merchant",
      PASSWORD: "secret",
    }),
    mockFetch,
  );

  assert.equal(provider.isConfigured("BKASH"), true);
  assert.equal(provider.isConfigured("NAGAD"), false);

  const result = await provider.submitPayout({
    requestId: "req-1",
    payoutMethod: "BKASH",
    destinationAccount: "01712345678",
    amountPoisha: 95_000n,
    currency: "BDT",
  });
  assert.deepEqual(result, {
    providerReference: "BKASH_TRX_123",
    status: "COMPLETED",
    rawStatus: "Completed",
  });

  // Second call reuses cached token and does not hit token/grant again.
  await assert.rejects(
    provider.submitPayout({
      requestId: "req-2",
      payoutMethod: "BKASH",
      destinationAccount: "01999999999",
      amountPoisha: 50_000n,
      currency: "BDT",
    }),
    (err: unknown) => err instanceof PayoutProviderError && err.isDefinitiveFailure === true,
  );

  assert.equal(calls.filter((c) => c.url.endsWith("/token/grant")).length, 1);
  assert.equal(calls[1]?.body.amount, "950.00");
  assert.equal(calls[1]?.body.receiverMSISDN, "01712345678");
  assert.equal(calls[1]?.body.merchantInvoiceNumber, "req-1");
});

test("processCashOut decrypts bKash destination, pays net amount, and completes commission", async () => {
  const db = mockCashOutDatabase();
  const created = await walletService.createCashOut(
    user,
    100_000n,
    "BKASH",
    "01712345678",
    "bkash-process-key",
  );
  const encryptedPayload = db.createRequest.mock.calls[0]?.arguments[0].data.payoutAccountCiphertext;
  restore();

  transaction();
  let currentStatus: CashOutStatus = CashOutStatus.PENDING;
  let storedRef: string | null = null;
  let reservedBalance = 100_000n;

  stub(prisma.cashOutRequest, "findUnique", async () => ({
    id: created.id,
    userId: user.userId,
    walletId: wallet.id,
    grossAmount: 100_000n,
    commissionRateBps: 500,
    commissionAmount: 5_000n,
    netPayoutAmount: 95_000n,
    payoutMethod: "BKASH",
    payoutAccountCiphertext: encryptedPayload,
    payoutAccountLast4: "5678",
    status: currentStatus,
    providerReference: storedRef,
  }));
  stub(prisma.cashOutRequest, "updateMany", async ({ where, data }: any) => {
    if (where.status && where.status !== currentStatus) return { count: 0 };
    if (data.status) currentStatus = data.status;
    if (data.providerReference) storedRef = data.providerReference;
    return { count: 1 };
  });
  stub(prisma.wallet, "update", async ({ data }: any) => {
    if (data.reservedBalance?.decrement) reservedBalance -= data.reservedBalance.decrement;
    return { ...wallet, reservedBalance };
  });
  const commissionCreate = stub(prisma.companyCommission, "create", async ({ data }: any) => data);
  const txUpdate = stub(prisma.walletTransaction, "updateMany", async ({ data }: any) => data);
  stub(prisma.walletAdminAudit, "create", async ({ data }: any) => data);

  stub(payoutProvider, "isConfigured", (method?: string) => method === "BKASH");
  const submitPayout = stub(payoutProvider, "submitPayout", async (input: any) => {
    assert.equal(input.destinationAccount, "01712345678");
    assert.equal(input.amountPoisha, 95_000n);
    return { providerReference: "TRX999", status: "COMPLETED" as const };
  });

  try {
    const result = await walletService.processCashOut(
      { ...user, userId: "admin-1", role: ROLE.ADMIN },
      created.id,
    );
    assert.equal(result.status, CashOutStatus.COMPLETED);
    assert.equal(submitPayout.mock.callCount(), 1);
    assert.equal(reservedBalance, 0n);
    assert.equal(commissionCreate.mock.callCount(), 1);
    assert.equal(txUpdate.mock.calls[0]?.arguments[0].data.status, WalletTransactionStatus.COMPLETED);
  } finally {
    restore();
  }
});

test("processCashOut refunds user and reverses commission on definitive bKash failure", async () => {
  const db = mockCashOutDatabase();
  const created = await walletService.createCashOut(
    user,
    100_000n,
    "BKASH",
    "01712345678",
    "bkash-fail-key",
  );
  const encryptedPayload = db.createRequest.mock.calls[0]?.arguments[0].data.payoutAccountCiphertext;
  restore();

  transaction();
  let currentStatus: CashOutStatus = CashOutStatus.PENDING;
  let availableBalance = 0n;
  let reservedBalance = 100_000n;
  let companyBalance = 5_000n;

  stub(prisma.cashOutRequest, "findUnique", async () => ({
    id: created.id,
    userId: user.userId,
    walletId: wallet.id,
    grossAmount: 100_000n,
    commissionRateBps: 500,
    commissionAmount: 5_000n,
    netPayoutAmount: 95_000n,
    payoutMethod: "BKASH",
    payoutAccountCiphertext: encryptedPayload,
    payoutAccountLast4: "5678",
    status: currentStatus,
  }));
  stub(prisma.cashOutRequest, "updateMany", async ({ data }: any) => {
    if (data.status) currentStatus = data.status;
    return { count: 1 };
  });
  stub(prisma.walletTransaction, "create", async ({ data }: any) => data);
  stub(prisma.walletTransaction, "updateMany", async () => ({ count: 1 }));
  stub(prisma.companyAccountTransaction, "findUnique", async () => null);
  stub(prisma.companyAccount, "upsert", async () => ({ id: 1 }));
  stub(prisma.companyAccountTransaction, "create", async ({ data }: any) => data);
  stub(prisma.walletAdminAudit, "create", async ({ data }: any) => data);
  stub(prisma, "$queryRaw", async (query: TemplateStringsArray, ...values: bigint[]) => {
    if (query[0]?.includes('"company_accounts"')) {
      const amount = values[0]!;
      const previousBalance = companyBalance;
      companyBalance -= amount;
      return [{ previousBalance, newBalance: companyBalance }];
    }
    const [amount, reserveDelta] = values;
    const previousBalance = availableBalance;
    availableBalance += amount!;
    reservedBalance += reserveDelta!;
    return [{ previousBalance, newBalance: availableBalance }];
  });

  stub(payoutProvider, "isConfigured", (method?: string) => method === "BKASH");
  stub(payoutProvider, "submitPayout", async () => {
    throw new PayoutProviderError(502, "Receiver account is not a valid bKash wallet", true);
  });

  try {
    await assert.rejects(
      walletService.processCashOut(
        { ...user, userId: "admin-1", role: ROLE.ADMIN },
        created.id,
      ),
      /not a valid bKash wallet/,
    );
    assert.equal(currentStatus, CashOutStatus.FAILED);
    assert.equal(availableBalance, 100_000n);
    assert.equal(reservedBalance, 0n);
    assert.equal(companyBalance, 0n);
  } finally {
    restore();
  }
});

test("mobile banking cash-in creates an AamarPay checkout URL and credits wallet after verified callback", async () => {
  transaction();
  stub(prisma.wallet, "upsert", async () => wallet);
  stub(prisma.user, "findUnique", async () => ({ name: "Owner", email: user.email }));
  let currentStatus: WalletCashInStatus = WalletCashInStatus.PENDING;
  stub(prisma.walletCashIn, "upsert", async () => ({
    id: "cashin-aamarpay-1",
    userId: user.userId,
    walletId: wallet.id,
    amount: 50_000n,
    provider: "AAMARPAY",
    status: currentStatus,
    createdAt: new Date(),
  }));
  stub(prisma.walletCashIn, "update", async ({ data }: any) => ({
    id: "cashin-aamarpay-1",
    amount: 50_000n,
    status: WalletCashInStatus.PENDING,
    createdAt: new Date(),
    ...data,
  }));
  stub(prisma.walletCashIn, "findUnique", async () => ({
    id: "cashin-aamarpay-1",
    userId: user.userId,
    walletId: wallet.id,
    amount: 50_000n,
    provider: "AAMARPAY",
    status: currentStatus,
  }));
  stub(prisma.walletCashIn, "updateMany", async () => {
    if (currentStatus !== WalletCashInStatus.PENDING) return { count: 0 };
    currentStatus = WalletCashInStatus.COMPLETED;
    return { count: 1 };
  });
  let availableBalance = 0n;
  stub(prisma, "$queryRaw", async (_query: TemplateStringsArray, amount: bigint) => {
    const previousBalance = availableBalance;
    availableBalance += amount;
    return [{ previousBalance, newBalance: availableBalance }];
  });
  const createLedger = stub(prisma.walletTransaction, "create", async ({ data }: any) => data);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const urlStr = String(url);
    if (urlStr.includes("/jsonpost.php")) {
      return new Response(
        JSON.stringify({
          result: "true",
          payment_url: "https://sandbox.aamarpay.com/paynow/test-session",
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        pay_status: "Successful",
        amount: "500.00",
        currency: "BDT",
        pg_txnid: "AAMAR_PG_123",
        payment_type: "bKash",
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  try {
    const created = await walletService.createCashIn(
      user,
      50_000n,
      "aamarpay-key-1",
      "MOBILE_BANKING",
    );
    assert.equal(
      created.checkoutUrl,
      "https://sandbox.aamarpay.com/paynow/test-session",
    );

    const verified = await walletService.handleAamarPaySuccess("cashin-aamarpay-1");
    assert.deepEqual(verified, { handled: true, status: WalletCashInStatus.COMPLETED });
    assert.equal(availableBalance, 50_000n);
    assert.equal(createLedger.mock.callCount(), 1);
    assert.equal(createLedger.mock.calls[0]?.arguments[0].data.reference, "AAMAR_PG_123");
  } finally {
    globalThis.fetch = originalFetch;
    restore();
  }
});

test("bKash payout provider supports explicit sandbox mode in non-production", async () => {
  const sandboxProvider = createBkashPayoutProvider(() => ({ SANDBOX_MODE: true }));
  assert.equal(sandboxProvider.isConfigured("BKASH"), true);
  assert.equal(sandboxProvider.isConfigured("NAGAD"), false);

  const result = await sandboxProvider.submitPayout({
    requestId: "12345678-abcd-efgh",
    payoutMethod: "BKASH",
    destinationAccount: "01712345678",
    amountPoisha: 47_500n,
    currency: "BDT",
  });
  assert.equal(result.status, "COMPLETED");
  assert.equal(result.providerReference.startsWith("BKASH_SANDBOX_"), true);
});

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import status from "http-status";
import { prisma } from "../../lib/prisma.js";
import { AppError } from "../../error/errorHelpler/AppError.js";
import { envVars } from "../../config/env.config.js";
import { stripe } from "../../config/stripe.config.js";
import {
  CashOutStatus,
  CompanyAccountTransactionType,
  WalletCashInStatus,
  WalletTransactionStatus,
  WalletTransactionType,
} from "../../../generated/prisma/enums.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import type Stripe from "stripe";
import type { IRequestUser } from "../../interface/IrequestUser.interface.js";
import {
  calculateCommission,
  formatPoisha,
  parseBdtToPoisha,
  parseCommissionRateToBps,
} from "./wallet.money.js";
import { payoutProvider, PayoutProviderError } from "./payout.provider.js";
import { normalizeBdMobileNumber } from "./wallet.zodSchema.js";

const CASHOUT_MIN_DEFAULT = 10_000n;
const CASHOUT_MAX_DEFAULT = 100_000_000n;
const POST_FEE_DEFAULT = 1_000n;

type BalanceChange = {
  previousBalance: bigint;
  newBalance: bigint;
};

const ensureWallet = (userId: string) =>
  prisma.wallet.upsert({
    where: { userId },
    create: { userId },
    update: {},
  });

const getSettings = () =>
  prisma.walletCommissionSetting.upsert({
    where: { id: 1 },
    create: {
      id: 1,
      commissionRateBps: 500,
      minimumCashOutPoisha: CASHOUT_MIN_DEFAULT,
      maximumCashOutPoisha: CASHOUT_MAX_DEFAULT,
      paidPostFeePoisha: POST_FEE_DEFAULT,
    },
    update: {},
  });

const createBalanceChange = async (
  tx: Prisma.TransactionClient,
  walletId: string,
  amount: bigint,
  direction: "CREDIT" | "DEBIT",
  reserveDelta = 0n,
): Promise<BalanceChange> => {
  if (direction === "CREDIT") {
    const [change] = await tx.$queryRaw<BalanceChange[]>`
      UPDATE "wallets"
      SET "availableBalance" = "availableBalance" + ${amount},
          "reservedBalance" = "reservedBalance" + ${reserveDelta},
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE "id" = ${walletId}
      RETURNING "availableBalance" - ${amount} AS "previousBalance",
                "availableBalance" AS "newBalance"
    `;
    if (!change) throw new AppError(status.NOT_FOUND, "Wallet not found");
    return change;
  }

  const [change] = await tx.$queryRaw<BalanceChange[]>`
    UPDATE "wallets"
    SET "availableBalance" = "availableBalance" - ${amount},
        "reservedBalance" = "reservedBalance" + ${reserveDelta},
        "updatedAt" = CURRENT_TIMESTAMP
    WHERE "id" = ${walletId}
      AND "availableBalance" >= ${amount}
    RETURNING "availableBalance" + ${amount} AS "previousBalance",
              "availableBalance" AS "newBalance"
  `;
  if (!change) {
    throw new AppError(status.CONFLICT, "Insufficient wallet balance");
  }
  return change;
};

const changeCompanyCommissionBalance = async (
  tx: Prisma.TransactionClient,
  cashOutRequestId: string,
  amount: bigint,
  transactionType: CompanyAccountTransactionType,
  description: string,
) => {
  if (amount <= 0n) return null;
  const idempotencyKey =
    transactionType === CompanyAccountTransactionType.CASH_OUT_COMMISSION
      ? `cashout-commission:${cashOutRequestId}`
      : `cashout-commission-reversal:${cashOutRequestId}`;
  const existing = await tx.companyAccountTransaction.findUnique({
    where: { idempotencyKey },
  });
  if (existing) return existing;

  const account = await tx.companyAccount.upsert({
    where: { id: 1 },
    create: { id: 1 },
    update: {},
  });
  const isCredit =
    transactionType === CompanyAccountTransactionType.CASH_OUT_COMMISSION;
  const [balance] = isCredit
    ? await tx.$queryRaw<BalanceChange[]>`
        UPDATE "company_accounts"
        SET "balancePoisha" = "balancePoisha" + ${amount},
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${account.id}
        RETURNING "balancePoisha" - ${amount} AS "previousBalance",
                  "balancePoisha" AS "newBalance"
      `
    : await tx.$queryRaw<BalanceChange[]>`
        UPDATE "company_accounts"
        SET "balancePoisha" = "balancePoisha" - ${amount},
            "updatedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${account.id}
          AND "balancePoisha" >= ${amount}
        RETURNING "balancePoisha" + ${amount} AS "previousBalance",
                  "balancePoisha" AS "newBalance"
      `;
  if (!balance) {
    throw new AppError(
      status.CONFLICT,
      "Company commission balance is insufficient to reverse this cash-out commission",
    );
  }

  return tx.companyAccountTransaction.create({
    data: {
      accountId: account.id,
      cashOutRequestId,
      transactionType,
      amountPoisha: amount,
      previousBalance: balance.previousBalance,
      newBalance: balance.newBalance,
      idempotencyKey,
      description,
    },
  });
};

const serializeWallet = (wallet: {
  id: string;
  userId: string;
  availableBalance: bigint;
  reservedBalance: bigint;
  currency: string;
  createdAt: Date;
  updatedAt: Date;
}) => ({
  id: wallet.id,
  userId: wallet.userId,
  availableBalance: formatPoisha(wallet.availableBalance),
  availableBalancePoisha: wallet.availableBalance.toString(),
  reservedBalance: formatPoisha(wallet.reservedBalance),
  reservedBalancePoisha: wallet.reservedBalance.toString(),
  currency: wallet.currency,
  createdAt: wallet.createdAt,
  updatedAt: wallet.updatedAt,
});

const serializeTransaction = <
  T extends {
    amount: bigint;
    previousBalance: bigint;
    newBalance: bigint;
  },
>(
  transaction: T,
) => ({
  ...transaction,
  amount: formatPoisha(transaction.amount),
  amountPoisha: transaction.amount.toString(),
  previousBalance: formatPoisha(transaction.previousBalance),
  previousBalancePoisha: transaction.previousBalance.toString(),
  newBalance: formatPoisha(transaction.newBalance),
  newBalancePoisha: transaction.newBalance.toString(),
});

const serializeCashOut = <T extends {
  grossAmount: bigint;
  commissionAmount: bigint;
  netPayoutAmount: bigint;
  payoutAccountCiphertext: string;
}>(
  request: T,
) => {
  const { payoutAccountCiphertext, ...safeRequest } = request;
  return {
    ...safeRequest,
    grossAmount: formatPoisha(request.grossAmount),
    grossAmountPoisha: request.grossAmount.toString(),
    commissionAmount: formatPoisha(request.commissionAmount),
    commissionAmountPoisha: request.commissionAmount.toString(),
    netPayoutAmount: formatPoisha(request.netPayoutAmount),
    netPayoutAmountPoisha: request.netPayoutAmount.toString(),
  };
};

const getPayoutEncryptionKey = () =>
  createHash("sha256")
    .update(envVars.BETTER_AUTH_SECRET)
    .update("eco-spark-wallet-payout-destination-v1")
    .digest();

const encryptPayoutAccount = (account: string) => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getPayoutEncryptionKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(account, "utf8"),
    cipher.final(),
  ]);
  return `v1:${iv.toString("base64url")}:${cipher.getAuthTag().toString("base64url")}:${encrypted.toString("base64url")}`;
};

const decryptPayoutAccount = (ciphertext: string): string => {
  const parts = ciphertext.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new AppError(status.INTERNAL_SERVER_ERROR, "Invalid encrypted payout destination format");
  }
  const [, ivB64, tagB64, dataB64] = parts;
  const decipher = createDecipheriv(
    "aes-256-gcm",
    getPayoutEncryptionKey(),
    Buffer.from(ivB64!, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagB64!, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64!, "base64url")),
    decipher.final(),
  ]).toString("utf8");
};

const getWallet = async (user: IRequestUser) =>
  serializeWallet(await ensureWallet(user.userId));

const getTransactions = async (
  user: IRequestUser,
  requestedPage: number,
  requestedLimit: number,
) => {
  const page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const limit = Number.isInteger(requestedLimit)
    ? Math.min(Math.max(requestedLimit, 1), 100)
    : 20;
  const wallet = await ensureWallet(user.userId);
  const [items, total] = await prisma.$transaction([
    prisma.walletTransaction.findMany({
      where: { walletId: wallet.id },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.walletTransaction.count({ where: { walletId: wallet.id } }),
  ]);

  return {
    data: items.map(serializeTransaction),
    meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
};

const getCashIns = async (user: IRequestUser) => {
  const cashIns = await prisma.walletCashIn.findMany({
    where: { userId: user.userId },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: {
      id: true,
      amount: true,
      provider: true,
      externalReference: true,
      status: true,
      createdAt: true,
      updatedAt: true,
      processedAt: true,
    },
  });
  return cashIns.map((cashIn) => ({
    ...cashIn,
    amount: formatPoisha(cashIn.amount),
    amountPoisha: cashIn.amount.toString(),
  }));
};

const requireAamarPayConfig = () => {
  const { BASE_URL, STORE_ID, SIGNATURE_KEY } = envVars.AAMARPAY;
  if (!BASE_URL || !STORE_ID || !SIGNATURE_KEY) {
    throw new AppError(
      status.SERVICE_UNAVAILABLE,
      "Mobile banking gateway (AamarPay) is not configured.",
    );
  }
  return {
    baseUrl: BASE_URL.replace(/\/+$/, ""),
    storeId: STORE_ID,
    signatureKey: SIGNATURE_KEY,
  };
};

const createCashIn = async (
  user: IRequestUser,
  amount: bigint,
  idempotencyKey: string,
  channel: "CARD" | "MOBILE_BANKING" = "CARD",
) => {
  if (amount <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AppError(status.BAD_REQUEST, "Cash-in amount must be positive and within the supported payment range");
  }
  const provider = channel === "MOBILE_BANKING" ? "AAMARPAY" : "STRIPE";
  const wallet = await ensureWallet(user.userId);
  const cashIn = await prisma.walletCashIn.upsert({
    where: { userId_idempotencyKey: { userId: user.userId, idempotencyKey } },
    create: {
      userId: user.userId,
      walletId: wallet.id,
      amount,
      provider,
      idempotencyKey,
    },
    update: {},
  });
  if (cashIn.amount !== amount) {
    throw new AppError(status.CONFLICT, "Idempotency key was already used for a different amount");
  }
  if (cashIn.provider && cashIn.provider !== provider) {
    throw new AppError(status.CONFLICT, "Idempotency key was already used for a different payment channel");
  }
  if (cashIn.status !== WalletCashInStatus.PENDING) {
    return {
      cashIn: {
        id: cashIn.id,
        amount: formatPoisha(cashIn.amount),
        status: cashIn.status,
        createdAt: cashIn.createdAt,
      },
      checkoutUrl: null,
    };
  }
  try {
    if (channel === "MOBILE_BANKING") {
      const aamarPay = requireAamarPayConfig();
      const backendUrl = envVars.BETTER_AUTH_URL.trim().replace(/\/+$/, "");
      const customer = await prisma.user.findUnique({
        where: { id: user.userId },
        select: { name: true, email: true },
      });
      const response = await fetch(`${aamarPay.baseUrl}/jsonpost.php`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          store_id: aamarPay.storeId,
          tran_id: cashIn.id,
          success_url: `${backendUrl}/api/v1/wallet/cash-in/aamarpay/success`,
          fail_url: `${backendUrl}/api/v1/wallet/cash-in/aamarpay/fail`,
          cancel_url: `${backendUrl}/api/v1/wallet/cash-in/aamarpay/cancel`,
          amount: formatPoisha(amount),
          currency: "BDT",
          signature_key: aamarPay.signatureKey,
          desc: "Eco Spark Hub wallet top-up",
          cus_name: customer?.name || "Eco Spark User",
          cus_email: customer?.email || user.email,
          cus_phone: "01700000000",
          type: "json",
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const data = (await response.json().catch(() => ({}))) as {
        result?: string | boolean;
        payment_url?: string;
        [key: string]: unknown;
      };
      if (!response.ok || String(data.result) !== "true" || !data.payment_url) {
        throw new AppError(
          status.BAD_GATEWAY,
          "Unable to start AamarPay mobile banking checkout.",
        );
      }
      const updated = await prisma.walletCashIn.update({
        where: { id: cashIn.id },
        data: { externalReference: cashIn.id },
      });
      return {
        cashIn: {
          id: updated.id,
          amount: formatPoisha(updated.amount),
          status: updated.status,
          createdAt: updated.createdAt,
        },
        checkoutUrl: data.payment_url,
      };
    }

    const session = await stripe.checkout.sessions.create(
      {
        mode: "payment",
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: "bdt",
              product_data: { name: "Eco Spark Hub wallet top-up" },
              unit_amount: Number(amount),
            },
            quantity: 1,
          },
        ],
        metadata: { walletCashInId: cashIn.id, userId: user.userId },
        payment_intent_data: {
          metadata: { walletCashInId: cashIn.id, userId: user.userId },
        },
        success_url: `${envVars.FRONTEND_URL}/dashboard/user/wallet?cashIn=success`,
        cancel_url: `${envVars.FRONTEND_URL}/dashboard/user/wallet?cashIn=cancelled`,
      },
      { idempotencyKey: `wallet-cashin-${cashIn.id}` },
    );
    const updated = await prisma.walletCashIn.update({
      where: { id: cashIn.id },
      data: {
        stripeCheckoutSessionId: session.id,
        externalReference: session.id,
      },
    });
    return {
      cashIn: {
        id: updated.id,
        amount: formatPoisha(updated.amount),
        status: updated.status,
        createdAt: updated.createdAt,
      },
      checkoutUrl: session.url,
    };
  } catch (error) {
    await prisma.walletCashIn.updateMany({
      where: { id: cashIn.id, status: WalletCashInStatus.PENDING },
      data: { status: WalletCashInStatus.FAILED, processedAt: new Date() },
    });
    throw error;
  }
};

const handleAamarPaySuccess = async (merTxnId: string) => {
  if (!merTxnId) {
    throw new AppError(status.BAD_REQUEST, "Missing AamarPay transaction reference");
  }
  const cashIn = await prisma.walletCashIn.findUnique({ where: { id: merTxnId } });
  if (!cashIn || cashIn.provider !== "AAMARPAY") {
    throw new AppError(status.NOT_FOUND, "Wallet cash-in request not found");
  }
  if (cashIn.status === WalletCashInStatus.COMPLETED) {
    return { handled: true as const, status: WalletCashInStatus.COMPLETED };
  }

  const aamarPay = requireAamarPayConfig();
  const verifyUrl =
    `${aamarPay.baseUrl}/api/v1/trxcheck/request.php` +
    `?request_id=${encodeURIComponent(merTxnId)}` +
    `&store_id=${encodeURIComponent(aamarPay.storeId)}` +
    `&signature_key=${encodeURIComponent(aamarPay.signatureKey)}` +
    `&type=json`;

  const verifyResponse = await fetch(verifyUrl, {
    signal: AbortSignal.timeout(20_000),
  });
  const verified = (await verifyResponse.json().catch(() => ({}))) as {
    pay_status?: string;
    amount?: string | number;
    currency?: string;
    currency_merchant?: string;
    pg_txnid?: string;
    payment_type?: string;
  };

  if (
    !verifyResponse.ok ||
    verified.pay_status !== "Successful" ||
    (verified.currency ?? verified.currency_merchant)?.toUpperCase() !== "BDT" ||
    parseBdtToPoisha(String(verified.amount ?? "0")) !== cashIn.amount
  ) {
    throw new AppError(status.BAD_REQUEST, "AamarPay transaction verification failed");
  }

  await prisma.$transaction(async (tx) => {
    const changed = await tx.walletCashIn.updateMany({
      where: { id: cashIn.id, status: WalletCashInStatus.PENDING },
      data: {
        status: WalletCashInStatus.COMPLETED,
        externalReference: verified.pg_txnid || cashIn.id,
        processedAt: new Date(),
      },
    });
    if (changed.count === 0) return;
    const balance = await createBalanceChange(
      tx,
      cashIn.walletId,
      cashIn.amount,
      "CREDIT",
    );
    await tx.walletTransaction.create({
      data: {
        walletId: cashIn.walletId,
        type: WalletTransactionType.CASH_IN,
        amount: cashIn.amount,
        previousBalance: balance.previousBalance,
        newBalance: balance.newBalance,
        status: WalletTransactionStatus.COMPLETED,
        reference: verified.pg_txnid || cashIn.id,
        idempotencyKey: `cashin:${cashIn.id}`,
        description: verified.payment_type
          ? `Verified AamarPay top-up (${verified.payment_type})`
          : "Verified AamarPay mobile banking wallet top-up",
      },
    });
  });

  return { handled: true as const, status: WalletCashInStatus.COMPLETED };
};

const handleAamarPayFailure = async (merTxnId?: string) => {
  if (!merTxnId) return;
  await prisma.walletCashIn.updateMany({
    where: {
      id: merTxnId,
      provider: "AAMARPAY",
      status: WalletCashInStatus.PENDING,
    },
    data: {
      status: WalletCashInStatus.FAILED,
      processedAt: new Date(),
    },
  });
};

const applyCashInStripeEvent = async (event: Stripe.Event) => {
  if (
    event.type !== "checkout.session.completed" &&
    event.type !== "checkout.session.async_payment_succeeded" &&
    event.type !== "checkout.session.async_payment_failed" &&
    event.type !== "checkout.session.expired"
  ) {
    return { handled: false as const };
  }

  const session = event.data.object as Stripe.Checkout.Session;
  const cashInId = session.metadata?.walletCashInId;
  if (!cashInId) return { handled: false as const };

  const cashIn = await prisma.walletCashIn.findUnique({
    where: { id: cashInId },
  });
  if (!cashIn) {
    throw new AppError(status.NOT_FOUND, "Wallet cash-in request not found");
  }
  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded"
  ) {
    if (
      session.payment_status !== "paid" ||
      session.currency?.toLowerCase() !== "bdt" ||
      BigInt(session.amount_total ?? 0) !== cashIn.amount ||
      session.metadata?.userId !== cashIn.userId
    ) {
      throw new AppError(status.BAD_REQUEST, "Stripe cash-in amount, currency, or owner verification failed");
    }
    await prisma.$transaction(async (tx) => {
      const changed = await tx.walletCashIn.updateMany({
        where: { id: cashIn.id, status: WalletCashInStatus.PENDING },
        data: {
          status: WalletCashInStatus.COMPLETED,
          stripeEventId: event.id,
          externalReference:
            typeof session.payment_intent === "string"
              ? session.payment_intent
              : session.id,
          processedAt: new Date(),
        },
      });
      if (changed.count === 0) return;
      const balance = await createBalanceChange(
        tx,
        cashIn.walletId,
        cashIn.amount,
        "CREDIT",
      );
      await tx.walletTransaction.create({
        data: {
          walletId: cashIn.walletId,
          type: WalletTransactionType.CASH_IN,
          amount: cashIn.amount,
          previousBalance: balance.previousBalance,
          newBalance: balance.newBalance,
          status: WalletTransactionStatus.COMPLETED,
          reference: session.id,
          idempotencyKey: `cashin:${cashIn.id}`,
          description: "Verified Stripe wallet top-up",
        },
      });
    });
  } else {
    await prisma.walletCashIn.updateMany({
      where: { id: cashIn.id, status: WalletCashInStatus.PENDING },
      data: {
        status: WalletCashInStatus.FAILED,
        stripeEventId: event.id,
        processedAt: new Date(),
      },
    });
  }

  return { handled: true as const };
};

const normalizePayoutAccount = (
  payoutMethod: "BKASH" | "NAGAD" | "ROCKET" | "BANK_TRANSFER",
  payoutAccount: string,
) => {
  const trimmed = payoutAccount.trim();
  if (payoutMethod === "BKASH" || payoutMethod === "NAGAD" || payoutMethod === "ROCKET") {
    const normalized = normalizeBdMobileNumber(trimmed);
    if (!normalized) {
      throw new AppError(
        status.BAD_REQUEST,
        `Enter a valid 11-digit Bangladeshi ${payoutMethod} number (e.g. 01712345678).`,
      );
    }
    return normalized;
  }
  return trimmed;
};

const createCashOut = async (
  user: IRequestUser,
  amount: bigint,
  payoutMethod: "BKASH" | "NAGAD" | "ROCKET" | "BANK_TRANSFER",
  payoutAccount: string,
  idempotencyKey: string,
) => {
  const payoutAccountNormalized = normalizePayoutAccount(payoutMethod, payoutAccount);
  const last4 = payoutAccountNormalized.replace(/\s/g, "").slice(-4);
  const wallet = await ensureWallet(user.userId);
  const existing = await prisma.cashOutRequest.findUnique({
    where: { userId_idempotencyKey: { userId: user.userId, idempotencyKey } },
  });
  if (existing) {
    if (
      existing.grossAmount !== amount ||
      existing.payoutMethod !== payoutMethod ||
      existing.payoutAccountLast4 !== last4
    ) {
      throw new AppError(status.CONFLICT, "Idempotency key was already used for a different cash-out request");
    }
    return serializeCashOut(existing);
  }

  const settings = await getSettings();
  if (
    amount < settings.minimumCashOutPoisha ||
    amount > settings.maximumCashOutPoisha
  ) {
    throw new AppError(
      status.BAD_REQUEST,
      `Cash-out amount must be between ৳${formatPoisha(settings.minimumCashOutPoisha)} and ৳${formatPoisha(settings.maximumCashOutPoisha)}`,
    );
  }
  const commission = calculateCommission(amount, settings.commissionRateBps);

  try {
    return await prisma.$transaction(async (tx) => {
      const balance = await createBalanceChange(
        tx,
        wallet.id,
        amount,
        "DEBIT",
        amount,
      );
      const request = await tx.cashOutRequest.create({
        data: {
          userId: user.userId,
          walletId: wallet.id,
          grossAmount: amount,
          commissionRateBps: settings.commissionRateBps,
          commissionAmount: commission,
          netPayoutAmount: amount - commission,
          payoutMethod,
          payoutAccountCiphertext: encryptPayoutAccount(payoutAccountNormalized),
          payoutAccountLast4: last4,
          idempotencyKey,
        },
      });
      await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: WalletTransactionType.CASH_OUT,
          amount,
          previousBalance: balance.previousBalance,
          newBalance: balance.newBalance,
          status: WalletTransactionStatus.PENDING,
          reference: request.id,
          idempotencyKey: `cashout:${request.id}`,
          description: `Cash-out reserved via ${payoutMethod}`,
        },
      });
      await changeCompanyCommissionBalance(
        tx,
        request.id,
        commission,
        CompanyAccountTransactionType.CASH_OUT_COMMISSION,
        `Provisional commission for cash-out request ${request.id}`,
      );
      return serializeCashOut(request);
    });
  } catch (error) {
    const retry = await prisma.cashOutRequest.findUnique({
      where: { userId_idempotencyKey: { userId: user.userId, idempotencyKey } },
    });
    if (retry) {
      if (retry.grossAmount !== amount || retry.payoutMethod !== payoutMethod) {
        throw new AppError(status.CONFLICT, "Idempotency key was already used for a different cash-out request");
      }
      return serializeCashOut(retry);
    }
    throw error;
  }
};

const getMyCashOuts = async (user: IRequestUser) => {
  const requests = await prisma.cashOutRequest.findMany({
    where: { userId: user.userId },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return requests.map(serializeCashOut);
};

const refundCashOutReservation = async (
  tx: Prisma.TransactionClient,
  request: {
    id: string;
    walletId: string;
    grossAmount: bigint;
    commissionAmount: bigint;
  },
  options: {
    expectedStatuses: CashOutStatus[];
    nextStatus: CashOutStatus;
    failureReason: string;
    ledgerDescription: string;
    companyDescription: string;
  },
) => {
  const changed = await tx.cashOutRequest.updateMany({
    where: { id: request.id, status: { in: options.expectedStatuses } },
    data: {
      status: options.nextStatus,
      failureReason: options.failureReason,
      processedAt: new Date(),
    },
  });
  if (!changed.count) {
    throw new AppError(status.CONFLICT, "Cash-out request was already processed");
  }
  const balance = await createBalanceChange(
    tx,
    request.walletId,
    request.grossAmount,
    "CREDIT",
    -request.grossAmount,
  );
  await tx.walletTransaction.create({
    data: {
      walletId: request.walletId,
      type: WalletTransactionType.CASH_OUT_REFUND,
      amount: request.grossAmount,
      previousBalance: balance.previousBalance,
      newBalance: balance.newBalance,
      status: WalletTransactionStatus.COMPLETED,
      reference: request.id,
      idempotencyKey: `cashout-refund:${request.id}`,
      description: options.ledgerDescription,
    },
  });
  await tx.walletTransaction.updateMany({
    where: {
      idempotencyKey: `cashout:${request.id}`,
      status: WalletTransactionStatus.PENDING,
    },
    data: { status: WalletTransactionStatus.FAILED },
  });
  await changeCompanyCommissionBalance(
    tx,
    request.id,
    request.commissionAmount,
    CompanyAccountTransactionType.COMMISSION_REVERSAL,
    options.companyDescription,
  );
};

const cancelCashOut = async (
  user: IRequestUser,
  requestId: string,
  cancellationReason: string,
) =>
  prisma.$transaction(async (tx) => {
    const request = await tx.cashOutRequest.findFirst({
      where: { id: requestId, userId: user.userId },
    });
    if (!request) throw new AppError(status.NOT_FOUND, "Cash-out request not found");
    if (request.status !== CashOutStatus.PENDING) {
      throw new AppError(status.CONFLICT, "Only pending cash-outs can be canceled");
    }
    const trimmedReason = cancellationReason.trim();
    await refundCashOutReservation(tx, request, {
      expectedStatuses: [CashOutStatus.PENDING],
      nextStatus: CashOutStatus.CANCELLED,
      failureReason: trimmedReason,
      ledgerDescription: "Cash-out canceled; reserved funds returned",
      companyDescription: `Commission reversed because the user canceled cash-out request ${request.id}: ${trimmedReason}`,
    });
    return { id: request.id, status: CashOutStatus.CANCELLED };
  });

const listAdminCashOuts = async (page: number, limit: number) => {
  const safePage = Number.isInteger(page) && page > 0 ? page : 1;
  const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 100) : 20;
  const [requests, total] = await prisma.$transaction([
    prisma.cashOutRequest.findMany({
      orderBy: { createdAt: "desc" },
      skip: (safePage - 1) * safeLimit,
      take: safeLimit,
      select: {
        id: true,
        userId: true,
        walletId: true,
        grossAmount: true,
        commissionRateBps: true,
        commissionAmount: true,
        netPayoutAmount: true,
        payoutMethod: true,
        payoutAccountLast4: true,
        status: true,
        providerReference: true,
        failureReason: true,
        createdAt: true,
        updatedAt: true,
        processedAt: true,
        user: { select: { id: true, name: true, email: true } },
      },
    }),
    prisma.cashOutRequest.count(),
  ]);
  return {
    data: requests.map((request) => ({
      ...request,
      grossAmount: formatPoisha(request.grossAmount),
      grossAmountPoisha: request.grossAmount.toString(),
      commissionAmount: formatPoisha(request.commissionAmount),
      commissionAmountPoisha: request.commissionAmount.toString(),
      netPayoutAmount: formatPoisha(request.netPayoutAmount),
      netPayoutAmountPoisha: request.netPayoutAmount.toString(),
    })),
    meta: { page: safePage, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) },
  };
};

const rejectCashOut = async (
  admin: IRequestUser,
  requestId: string,
  failureReason: string,
) =>
  prisma.$transaction(async (tx) => {
    const request = await tx.cashOutRequest.findFirst({
      where: { id: requestId },
    });
    if (!request) throw new AppError(status.NOT_FOUND, "Cash-out request not found");
    if (request.status !== CashOutStatus.PENDING) {
      throw new AppError(status.CONFLICT, "Only pending cash-outs can be rejected");
    }
    const trimmedReason = failureReason.trim();
    await refundCashOutReservation(tx, request, {
      expectedStatuses: [CashOutStatus.PENDING],
      nextStatus: CashOutStatus.REJECTED,
      failureReason: trimmedReason,
      ledgerDescription: "Cash-out rejected; reserved funds returned",
      companyDescription: `Commission reversed because admin rejected cash-out request ${request.id}`,
    });
    await tx.walletAdminAudit.create({
      data: {
        adminId: admin.userId,
        action: "CASH_OUT_REJECTED",
        targetId: request.id,
        details: { failureReason: trimmedReason },
      },
    });
    return { id: request.id, status: CashOutStatus.REJECTED };
  });

const failCashOutAfterProviderFailure = async (
  requestId: string,
  failureReason: string,
  actorId = "PAYOUT_PROVIDER",
) =>
  prisma.$transaction(async (tx) => {
    const request = await tx.cashOutRequest.findUnique({
      where: { id: requestId },
    });
    if (!request) throw new AppError(status.NOT_FOUND, "Cash-out request not found");
    if (request.status !== CashOutStatus.PROCESSING) {
      throw new AppError(status.CONFLICT, "Only processing cash-outs can be marked failed");
    }
    const trimmedReason = failureReason.trim();
    await refundCashOutReservation(tx, request, {
      expectedStatuses: [CashOutStatus.PROCESSING],
      nextStatus: CashOutStatus.FAILED,
      failureReason: trimmedReason,
      ledgerDescription: "Cash-out failed at payout provider; reserved funds returned",
      companyDescription: `Commission reversed because payout failed for cash-out request ${request.id}: ${trimmedReason}`,
    });
    await tx.walletAdminAudit.create({
      data: {
        adminId: actorId,
        action: "CASH_OUT_FAILED",
        targetId: request.id,
        details: { failureReason: trimmedReason },
      },
    });
    return { id: request.id, status: CashOutStatus.FAILED };
  });

const processCashOut = async (
  admin: IRequestUser,
  requestId: string,
) => {
  const existing = await prisma.cashOutRequest.findUnique({
    where: { id: requestId },
  });
  if (!existing) {
    throw new AppError(status.NOT_FOUND, "Cash-out request not found");
  }
  if (existing.status !== CashOutStatus.PENDING) {
    throw new AppError(status.CONFLICT, "Only pending cash-outs can be processed");
  }
  if (!payoutProvider.isConfigured(existing.payoutMethod)) {
    throw new AppError(
      status.SERVICE_UNAVAILABLE,
      `No approved payout provider is configured for ${existing.payoutMethod}. This request remains pending and no payout was attempted.`,
    );
  }

  // Acquire the PENDING -> PROCESSING lock before calling the external provider to prevent double disbursement.
  const locked = await prisma.$transaction(async (tx) => {
    const changed = await tx.cashOutRequest.updateMany({
      where: { id: requestId, status: CashOutStatus.PENDING },
      data: { status: CashOutStatus.PROCESSING },
    });
    if (!changed.count) {
      throw new AppError(status.CONFLICT, "Cash-out request was already processed");
    }
    await tx.walletAdminAudit.create({
      data: {
        adminId: admin.userId,
        action: "CASH_OUT_PROCESSING_STARTED",
        targetId: requestId,
        details: {
          payoutMethod: existing.payoutMethod,
          netPayoutPoisha: existing.netPayoutAmount.toString(),
        },
      },
    });
    return existing;
  });

  const destinationAccount = decryptPayoutAccount(locked.payoutAccountCiphertext);

  let payoutResult;
  try {
    payoutResult = await payoutProvider.submitPayout({
      requestId: locked.id,
      payoutMethod: locked.payoutMethod,
      destinationAccount,
      amountPoisha: locked.netPayoutAmount,
      currency: "BDT",
    });
  } catch (error) {
    if (error instanceof PayoutProviderError && error.isDefinitiveFailure) {
      await failCashOutAfterProviderFailure(locked.id, error.message, admin.userId);
    } else {
      await prisma.walletAdminAudit.create({
        data: {
          adminId: admin.userId,
          action: "CASH_OUT_PROVIDER_UNCERTAIN",
          targetId: locked.id,
          details: {
            message: error instanceof Error ? error.message : "Unknown payout provider error",
          },
        },
      });
    }
    throw error;
  }

  await prisma.cashOutRequest.updateMany({
    where: { id: locked.id, status: CashOutStatus.PROCESSING },
    data: { providerReference: payoutResult.providerReference },
  });

  if (payoutResult.status === "COMPLETED") {
    return completeCashOutAfterProviderConfirmation(
      locked.id,
      payoutResult.providerReference,
      admin.userId,
    );
  }

  return {
    id: locked.id,
    status: CashOutStatus.PROCESSING,
    providerReference: payoutResult.providerReference,
  };
};

const getSettingsForAdmin = async () => {
  const settings = await getSettings();
  return {
    commissionRatePercent: settings.commissionRateBps / 100,
    commissionRateBps: settings.commissionRateBps,
    minimumCashOutBdt: formatPoisha(settings.minimumCashOutPoisha),
    maximumCashOutBdt: formatPoisha(settings.maximumCashOutPoisha),
    paidPostFeeBdt: formatPoisha(settings.paidPostFeePoisha),
    updatedBy: settings.updatedBy,
    updatedAt: settings.updatedAt,
  };
};

const updateSettings = async (
  admin: IRequestUser,
  input: {
    commissionRatePercent: number;
    minimumCashOutPoisha: bigint;
    maximumCashOutPoisha: bigint;
    paidPostFeePoisha: bigint;
  },
) => {
  const commissionRateBps = parseCommissionRateToBps(input.commissionRatePercent);
  if (commissionRateBps === null) {
    throw new AppError(status.BAD_REQUEST, "Commission percentage supports up to two decimal places");
  }
  if (input.maximumCashOutPoisha < input.minimumCashOutPoisha) {
    throw new AppError(status.BAD_REQUEST, "Maximum cash-out must be at least the minimum");
  }
  const previous = await getSettings();
  const settings = await prisma.$transaction(async (tx) => {
    const updated = await tx.walletCommissionSetting.update({
      where: { id: 1 },
      data: {
        commissionRateBps,
        minimumCashOutPoisha: input.minimumCashOutPoisha,
        maximumCashOutPoisha: input.maximumCashOutPoisha,
        paidPostFeePoisha: input.paidPostFeePoisha,
        updatedBy: admin.userId,
      },
    });
    await tx.walletAdminAudit.create({
      data: {
        adminId: admin.userId,
        action: "WALLET_SETTINGS_UPDATED",
        targetId: "1",
        details: {
          previousCommissionRateBps: previous.commissionRateBps,
          commissionRateBps,
          previousMinimumCashOutPoisha: previous.minimumCashOutPoisha.toString(),
          minimumCashOutPoisha: input.minimumCashOutPoisha.toString(),
          previousMaximumCashOutPoisha: previous.maximumCashOutPoisha.toString(),
          maximumCashOutPoisha: input.maximumCashOutPoisha.toString(),
          previousPaidPostFeePoisha: previous.paidPostFeePoisha.toString(),
          paidPostFeePoisha: input.paidPostFeePoisha.toString(),
        },
      },
    });
    return updated;
  });
  return {
    commissionRatePercent: settings.commissionRateBps / 100,
    commissionRateBps: settings.commissionRateBps,
    minimumCashOutBdt: formatPoisha(settings.minimumCashOutPoisha),
    maximumCashOutBdt: formatPoisha(settings.maximumCashOutPoisha),
    paidPostFeeBdt: formatPoisha(settings.paidPostFeePoisha),
    updatedBy: settings.updatedBy,
    updatedAt: settings.updatedAt,
  };
};

const listCommissions = async (page: number, limit: number) => {
  const safePage = Number.isInteger(page) && page > 0 ? page : 1;
  const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 100) : 20;
  const [items, total] = await prisma.$transaction([
    prisma.companyCommission.findMany({
      orderBy: { createdAt: "desc" },
      skip: (safePage - 1) * safeLimit,
      take: safeLimit,
      include: {
        cashOutRequest: {
          select: {
            id: true,
            userId: true,
            payoutMethod: true,
            status: true,
            user: { select: { name: true, email: true } },
          },
        },
      },
    }),
    prisma.companyCommission.count(),
  ]);
  return {
    data: items.map((item) => ({
      ...item,
      grossAmount: formatPoisha(item.grossAmount),
      grossAmountPoisha: item.grossAmount.toString(),
      commissionAmount: formatPoisha(item.commissionAmount),
      commissionAmountPoisha: item.commissionAmount.toString(),
    })),
    meta: { page: safePage, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) },
  };
};

const getCompanyAccount = async (page: number, limit: number) => {
  const safePage = Number.isInteger(page) && page > 0 ? page : 1;
  const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 100) : 20;
  const account = await prisma.companyAccount.findUnique({ where: { id: 1 } });
  if (!account) {
    throw new AppError(
      status.SERVICE_UNAVAILABLE,
      "Company commission account is not initialized. Apply the company account database migration.",
    );
  }

  const [entries, total] = await prisma.$transaction([
    prisma.companyAccountTransaction.findMany({
      where: { accountId: account.id },
      orderBy: { createdAt: "desc" },
      skip: (safePage - 1) * safeLimit,
      take: safeLimit,
      include: {
        cashOutRequest: {
          select: {
            id: true,
            user: { select: { name: true, email: true } },
          },
        },
      },
    }),
    prisma.companyAccountTransaction.count({
      where: { accountId: account.id },
    }),
  ]);

  return {
    account: {
      id: account.id,
      balance: formatPoisha(account.balancePoisha),
      balancePoisha: account.balancePoisha.toString(),
      currency: account.currency,
      updatedAt: account.updatedAt,
    },
    transactions: {
      data: entries.map((entry) => ({
        ...entry,
        amount: formatPoisha(entry.amountPoisha),
        amountPoisha: entry.amountPoisha.toString(),
        previousBalance: formatPoisha(entry.previousBalance),
        previousBalancePoisha: entry.previousBalance.toString(),
        newBalance: formatPoisha(entry.newBalance),
        newBalancePoisha: entry.newBalance.toString(),
      })),
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit),
      },
    },
  };
};

const getPaidPostFee = async () => (await getSettings()).paidPostFeePoisha;

const chargePaidPostPublishingFee = async (
  tx: Prisma.TransactionClient,
  userId: string,
  postId: string,
) => {
  const idempotencyKey = `post-fee:${postId}`;
  const existing = await tx.walletTransaction.findUnique({
    where: { idempotencyKey },
  });
  if (existing) return existing;

  const settings = await tx.walletCommissionSetting.findUnique({
    where: { id: 1 },
  });
  const amount = settings?.paidPostFeePoisha ?? POST_FEE_DEFAULT;
  if (amount === 0n) return null;

  const wallet = await tx.wallet.upsert({
    where: { userId },
    create: { userId },
    update: {},
  });
  let balance: BalanceChange | undefined;
  [balance] = await tx.$queryRaw<BalanceChange[]>`
    UPDATE "wallets"
    SET "availableBalance" = "availableBalance" - ${amount},
        "updatedAt" = CURRENT_TIMESTAMP
    WHERE "id" = ${wallet.id}
      AND "availableBalance" >= ${amount}
    RETURNING "availableBalance" + ${amount} AS "previousBalance",
              "availableBalance" AS "newBalance"
  `;
  if (!balance) {
    throw new AppError(
      status.CONFLICT,
      `Insufficient wallet balance. Add funds before publishing this paid post (fee: ৳${formatPoisha(amount)}).`,
    );
  }
  return tx.walletTransaction.create({
    data: {
      walletId: wallet.id,
      type: WalletTransactionType.POST_FEE,
      amount,
      previousBalance: balance.previousBalance,
      newBalance: balance.newBalance,
      status: WalletTransactionStatus.COMPLETED,
      reference: postId,
      idempotencyKey,
      description: "Paid-post publishing fee",
    },
  });
};

const completeCashOutAfterProviderConfirmation = async (
  requestId: string,
  providerReference: string,
  actorId = "PAYOUT_PROVIDER",
) =>
  prisma.$transaction(async (tx) => {
    const request = await tx.cashOutRequest.findUnique({
      where: { id: requestId },
    });
    if (!request) throw new AppError(status.NOT_FOUND, "Cash-out request not found");
    if (
      request.status !== CashOutStatus.PROCESSING ||
      !request.providerReference ||
      request.providerReference !== providerReference
    ) {
      throw new AppError(status.CONFLICT, "Cash-out has no matching confirmed provider submission");
    }
    const changed = await tx.cashOutRequest.updateMany({
      where: { id: request.id, status: CashOutStatus.PROCESSING },
      data: {
        status: CashOutStatus.COMPLETED,
        processedAt: new Date(),
      },
    });
    if (!changed.count) {
      throw new AppError(status.CONFLICT, "Cash-out was already processed");
    }
    await tx.wallet.update({
      where: { id: request.walletId },
      data: { reservedBalance: { decrement: request.grossAmount } },
    });
    await tx.companyCommission.create({
      data: {
        cashOutRequestId: request.id,
        grossAmount: request.grossAmount,
        commissionRateBps: request.commissionRateBps,
        commissionAmount: request.commissionAmount,
      },
    });
    await tx.walletTransaction.updateMany({
      where: {
        idempotencyKey: `cashout:${request.id}`,
        status: WalletTransactionStatus.PENDING,
      },
      data: { status: WalletTransactionStatus.COMPLETED },
    });
    await tx.walletAdminAudit.create({
      data: {
        adminId: actorId,
        action: "CASH_OUT_COMPLETED",
        targetId: request.id,
        details: { providerReference },
      },
    });
    return {
      id: request.id,
      status: CashOutStatus.COMPLETED,
      providerReference,
    };
  });

export const walletService = {
  getWallet,
  getTransactions,
  getCashIns,
  createCashIn,
  handleAamarPaySuccess,
  handleAamarPayFailure,
  applyCashInStripeEvent,
  createCashOut,
  getMyCashOuts,
  cancelCashOut,
  listAdminCashOuts,
  rejectCashOut,
  processCashOut,
  getSettingsForAdmin,
  updateSettings,
  listCommissions,
  getCompanyAccount,
  getPaidPostFee,
  chargePaidPostPublishingFee,
  completeCashOutAfterProviderConfirmation,
  failCashOutAfterProviderFailure,
};

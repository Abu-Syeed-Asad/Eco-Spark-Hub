CREATE TYPE "WalletTransactionType" AS ENUM ('CASH_IN', 'CASH_OUT', 'POST_FEE', 'CASH_OUT_REFUND');
CREATE TYPE "WalletTransactionStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED');
CREATE TYPE "WalletCashInStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED');
CREATE TYPE "CashOutStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'REJECTED', 'CANCELLED');
CREATE TYPE "PayoutMethod" AS ENUM ('BKASH', 'NAGAD', 'ROCKET', 'BANK_TRANSFER');

CREATE TABLE "wallets" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "availableBalance" BIGINT NOT NULL DEFAULT 0,
    "reservedBalance" BIGINT NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL DEFAULT 'BDT',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "wallets_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "wallets_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "wallets_nonnegative_balances" CHECK ("availableBalance" >= 0 AND "reservedBalance" >= 0)
);

CREATE TABLE "wallet_transactions" (
    "id" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "type" "WalletTransactionType" NOT NULL,
    "amount" BIGINT NOT NULL,
    "previousBalance" BIGINT NOT NULL,
    "newBalance" BIGINT NOT NULL,
    "status" "WalletTransactionStatus" NOT NULL DEFAULT 'COMPLETED',
    "reference" TEXT,
    "idempotencyKey" TEXT,
    "description" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "wallet_transactions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "wallet_transactions_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "wallet_transactions_amount_positive" CHECK ("amount" > 0),
    CONSTRAINT "wallet_transactions_balance_nonnegative" CHECK ("previousBalance" >= 0 AND "newBalance" >= 0)
);

CREATE TABLE "wallet_cash_ins" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'STRIPE',
    "externalReference" TEXT,
    "stripeCheckoutSessionId" TEXT,
    "stripeEventId" TEXT,
    "status" "WalletCashInStatus" NOT NULL DEFAULT 'PENDING',
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "processedAt" TIMESTAMP(3),
    CONSTRAINT "wallet_cash_ins_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "wallet_cash_ins_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "wallet_cash_ins_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "wallet_cash_ins_amount_positive" CHECK ("amount" > 0)
);

CREATE TABLE "cash_out_requests" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "grossAmount" BIGINT NOT NULL,
    "commissionRateBps" INTEGER NOT NULL,
    "commissionAmount" BIGINT NOT NULL,
    "netPayoutAmount" BIGINT NOT NULL,
    "payoutMethod" "PayoutMethod" NOT NULL,
    "payoutAccountCiphertext" TEXT NOT NULL,
    "payoutAccountLast4" TEXT NOT NULL,
    "status" "CashOutStatus" NOT NULL DEFAULT 'PENDING',
    "providerReference" TEXT,
    "failureReason" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "processedAt" TIMESTAMP(3),
    CONSTRAINT "cash_out_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "cash_out_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "cash_out_requests_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "cash_out_requests_amounts_valid" CHECK ("grossAmount" > 0 AND "commissionRateBps" BETWEEN 0 AND 10000 AND "commissionAmount" >= 0 AND "netPayoutAmount" >= 0 AND "commissionAmount" + "netPayoutAmount" = "grossAmount")
);

CREATE TABLE "company_commissions" (
    "id" TEXT NOT NULL,
    "cashOutRequestId" TEXT NOT NULL,
    "grossAmount" BIGINT NOT NULL,
    "commissionRateBps" INTEGER NOT NULL,
    "commissionAmount" BIGINT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BDT',
    "status" TEXT NOT NULL DEFAULT 'COMPLETED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "company_commissions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "company_commissions_cashOutRequestId_fkey" FOREIGN KEY ("cashOutRequestId") REFERENCES "cash_out_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "company_commissions_amounts_valid" CHECK ("grossAmount" > 0 AND "commissionAmount" >= 0 AND "commissionRateBps" BETWEEN 0 AND 10000)
);

CREATE TABLE "wallet_commission_settings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "commissionRateBps" INTEGER NOT NULL DEFAULT 500,
    "minimumCashOutPoisha" BIGINT NOT NULL DEFAULT 10000,
    "maximumCashOutPoisha" BIGINT NOT NULL DEFAULT 100000000,
    "paidPostFeePoisha" BIGINT NOT NULL DEFAULT 1000,
    "updatedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "wallet_commission_settings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "wallet_commission_settings_singleton" CHECK ("id" = 1),
    CONSTRAINT "wallet_commission_settings_rate_valid" CHECK ("commissionRateBps" BETWEEN 0 AND 10000),
    CONSTRAINT "wallet_commission_settings_limits_valid" CHECK ("minimumCashOutPoisha" > 0 AND "maximumCashOutPoisha" >= "minimumCashOutPoisha" AND "paidPostFeePoisha" >= 0)
);

CREATE TABLE "wallet_admin_audits" (
    "id" TEXT NOT NULL,
    "adminId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "targetId" TEXT,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "wallet_admin_audits_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "wallets_userId_key" ON "wallets"("userId");
CREATE UNIQUE INDEX "wallet_transactions_idempotencyKey_key" ON "wallet_transactions"("idempotencyKey");
CREATE INDEX "wallet_transactions_walletId_createdAt_idx" ON "wallet_transactions"("walletId", "createdAt");
CREATE INDEX "wallet_transactions_reference_idx" ON "wallet_transactions"("reference");
CREATE UNIQUE INDEX "wallet_cash_ins_externalReference_key" ON "wallet_cash_ins"("externalReference");
CREATE UNIQUE INDEX "wallet_cash_ins_stripeCheckoutSessionId_key" ON "wallet_cash_ins"("stripeCheckoutSessionId");
CREATE UNIQUE INDEX "wallet_cash_ins_stripeEventId_key" ON "wallet_cash_ins"("stripeEventId");
CREATE UNIQUE INDEX "wallet_cash_ins_userId_idempotencyKey_key" ON "wallet_cash_ins"("userId", "idempotencyKey");
CREATE INDEX "wallet_cash_ins_userId_createdAt_idx" ON "wallet_cash_ins"("userId", "createdAt");
CREATE INDEX "wallet_cash_ins_status_createdAt_idx" ON "wallet_cash_ins"("status", "createdAt");
CREATE UNIQUE INDEX "cash_out_requests_providerReference_key" ON "cash_out_requests"("providerReference");
CREATE UNIQUE INDEX "cash_out_requests_userId_idempotencyKey_key" ON "cash_out_requests"("userId", "idempotencyKey");
CREATE INDEX "cash_out_requests_userId_createdAt_idx" ON "cash_out_requests"("userId", "createdAt");
CREATE INDEX "cash_out_requests_status_createdAt_idx" ON "cash_out_requests"("status", "createdAt");
CREATE UNIQUE INDEX "company_commissions_cashOutRequestId_key" ON "company_commissions"("cashOutRequestId");
CREATE INDEX "company_commissions_createdAt_idx" ON "company_commissions"("createdAt");
CREATE INDEX "wallet_admin_audits_adminId_createdAt_idx" ON "wallet_admin_audits"("adminId", "createdAt");
CREATE INDEX "wallet_admin_audits_targetId_createdAt_idx" ON "wallet_admin_audits"("targetId", "createdAt");

INSERT INTO "wallet_commission_settings" ("id", "commissionRateBps", "minimumCashOutPoisha", "maximumCashOutPoisha", "paidPostFeePoisha", "updatedAt")
VALUES (1, 500, 10000, 100000000, 1000, CURRENT_TIMESTAMP);

INSERT INTO "wallets" ("id", "userId", "availableBalance", "reservedBalance", "currency", "updatedAt")
SELECT gen_random_uuid()::text, "id", 0, 0, 'BDT', CURRENT_TIMESTAMP
FROM "user"
ON CONFLICT ("userId") DO NOTHING;

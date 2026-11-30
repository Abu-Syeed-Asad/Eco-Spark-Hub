CREATE TABLE "company_accounts" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "balancePoisha" BIGINT NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL DEFAULT 'BDT',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "company_accounts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "company_accounts_singleton" CHECK ("id" = 1),
    CONSTRAINT "company_accounts_balance_nonnegative" CHECK ("balancePoisha" >= 0)
);

CREATE TABLE "company_account_transactions" (
    "id" TEXT NOT NULL,
    "accountId" INTEGER NOT NULL,
    "cashOutRequestId" TEXT NOT NULL,
    "amountPoisha" BIGINT NOT NULL,
    "previousBalance" BIGINT NOT NULL,
    "newBalance" BIGINT NOT NULL,
    "description" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "company_account_transactions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "company_account_transactions_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "company_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "company_account_transactions_cashOutRequestId_fkey" FOREIGN KEY ("cashOutRequestId") REFERENCES "cash_out_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "company_account_transactions_amounts_valid" CHECK (
        "amountPoisha" > 0 AND
        "previousBalance" >= 0 AND
        "newBalance" = "previousBalance" + "amountPoisha"
    )
);

CREATE UNIQUE INDEX "company_account_transactions_cashOutRequestId_key"
    ON "company_account_transactions"("cashOutRequestId");
CREATE INDEX "company_account_transactions_accountId_createdAt_idx"
    ON "company_account_transactions"("accountId", "createdAt");

INSERT INTO "company_accounts" ("id", "balancePoisha", "currency", "updatedAt")
VALUES (1, 0, 'BDT', CURRENT_TIMESTAMP);

WITH completed_commissions AS (
    SELECT
        "cashOutRequestId",
        "commissionAmount",
        "createdAt",
        SUM("commissionAmount") OVER (
            ORDER BY "createdAt", "cashOutRequestId"
            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
        ) AS "newBalance"
    FROM "company_commissions"
    WHERE "status" = 'COMPLETED' AND "commissionAmount" > 0
)
INSERT INTO "company_account_transactions" (
    "id",
    "accountId",
    "cashOutRequestId",
    "amountPoisha",
    "previousBalance",
    "newBalance",
    "description",
    "createdAt"
)
SELECT
    gen_random_uuid()::text,
    1,
    "cashOutRequestId",
    "commissionAmount",
    "newBalance" - "commissionAmount",
    "newBalance",
    'Historical successful cash-out commission',
    "createdAt"
FROM completed_commissions;

UPDATE "company_accounts"
SET "balancePoisha" = COALESCE(
        (SELECT SUM("commissionAmount") FROM "company_commissions" WHERE "status" = 'COMPLETED'),
        0
    ),
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "id" = 1;

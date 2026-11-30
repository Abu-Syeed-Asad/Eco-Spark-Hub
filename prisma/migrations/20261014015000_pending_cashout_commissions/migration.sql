CREATE TYPE "CompanyAccountTransactionType" AS ENUM (
    'CASH_OUT_COMMISSION',
    'COMMISSION_REVERSAL'
);

DROP INDEX "company_account_transactions_cashOutRequestId_key";
ALTER TABLE "company_account_transactions"
    ADD COLUMN "transactionType" "CompanyAccountTransactionType" NOT NULL DEFAULT 'CASH_OUT_COMMISSION',
    ADD COLUMN "idempotencyKey" TEXT;

UPDATE "company_account_transactions"
SET "idempotencyKey" = 'cashout-commission:' || "cashOutRequestId";

ALTER TABLE "company_account_transactions"
    ALTER COLUMN "idempotencyKey" SET NOT NULL,
    DROP CONSTRAINT "company_account_transactions_amounts_valid",
    ADD CONSTRAINT "company_account_transactions_amounts_valid" CHECK (
        "amountPoisha" > 0 AND
        "previousBalance" >= 0 AND
        "newBalance" >= 0 AND
        (
            (
                "transactionType" = 'CASH_OUT_COMMISSION' AND
                "newBalance" = "previousBalance" + "amountPoisha"
            ) OR
            (
                "transactionType" = 'COMMISSION_REVERSAL' AND
                "previousBalance" >= "amountPoisha" AND
                "newBalance" = "previousBalance" - "amountPoisha"
            )
        )
    );

CREATE UNIQUE INDEX "company_account_transactions_idempotencyKey_key"
    ON "company_account_transactions"("idempotencyKey");
CREATE INDEX "company_account_transactions_cashOutRequestId_idx"
    ON "company_account_transactions"("cashOutRequestId");

WITH account_balance AS (
    SELECT "balancePoisha"
    FROM "company_accounts"
    WHERE "id" = 1
),
active_cashouts AS (
    SELECT
        "id",
        "commissionAmount",
        "createdAt",
        SUM("commissionAmount") OVER (
            ORDER BY "createdAt", "id"
            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
        ) AS "runningCommission"
    FROM "cash_out_requests"
    WHERE "status" IN ('PENDING', 'PROCESSING')
      AND "commissionAmount" > 0
      AND NOT EXISTS (
          SELECT 1
          FROM "company_account_transactions" AS existing
          WHERE existing."cashOutRequestId" = "cash_out_requests"."id"
            AND existing."transactionType" = 'CASH_OUT_COMMISSION'
      )
)
INSERT INTO "company_account_transactions" (
    "id",
    "accountId",
    "cashOutRequestId",
    "transactionType",
    "amountPoisha",
    "previousBalance",
    "newBalance",
    "idempotencyKey",
    "description",
    "createdAt"
)
SELECT
    gen_random_uuid()::text,
    1,
    active_cashouts."id",
    'CASH_OUT_COMMISSION',
    active_cashouts."commissionAmount",
    account_balance."balancePoisha" + active_cashouts."runningCommission" - active_cashouts."commissionAmount",
    account_balance."balancePoisha" + active_cashouts."runningCommission",
    'cashout-commission:' || active_cashouts."id",
    'Pending cash-out commission; reversed if request is canceled or rejected',
    active_cashouts."createdAt"
FROM active_cashouts
CROSS JOIN account_balance;

UPDATE "company_accounts"
SET "balancePoisha" = COALESCE(
        (
            SELECT SUM(
                CASE
                    WHEN "transactionType" = 'CASH_OUT_COMMISSION' THEN "amountPoisha"
                    ELSE -"amountPoisha"
                END
            )
            FROM "company_account_transactions"
            WHERE "accountId" = 1
        ),
        0
    ),
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "id" = 1;

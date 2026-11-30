# Wallet and transaction system

## Money and defaults

Wallet balances and ledger amounts are integer poisha (`1 BDT = 100 poisha`). API responses include human-readable decimal strings and, for balances/transactions, the exact poisha value. Commission calculations use integer basis points and round half-up to the nearest poisha. The initial cash-out commission is 500 basis points (5%); the initial paid-post publishing fee is ৳10.00. Cash-out limits initially range from ৳100.00 to ৳1,000,000.00.

The migration creates zero-balance wallets for existing accounts and seeds the singleton wallet settings row. Legacy `User.totalAmount` is deliberately left unchanged for reconciliation.

## Apply the migration

Review the migration and apply it through the normal deployment workflow:

```sh
pnpm prisma migrate deploy
pnpm prisma generate
```

For Neon, point the migration process at the direct (non-`-pooler`) connection string; keep the pooled URL for normal application traffic.
Do not manually credit wallets or edit ledger rows. Wallet balances are changed by transactional backend operations; ledger idempotency keys prevent duplicate credits and fees.

## API

All routes use the existing `/api/v1` API prefix and require a valid authenticated session, except the Stripe webhook route.

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/api/v1/wallet` | Current available and reserved balances |
| GET | `/api/v1/wallet/transactions?page=1&limit=20` | The caller's paginated wallet ledger |
| GET | `/api/v1/wallet/cash-ins` | The caller's top-up attempts |
| POST | `/api/v1/wallet/cash-in` | Create a Stripe Checkout top-up session |
| GET | `/api/v1/wallet/cash-out` | The caller's cash-out requests |
| POST | `/api/v1/wallet/cash-out` | Reserve funds and create a cash-out request |
| POST | `/api/v1/wallet/cash-out/:id/cancel` | Cancel a pending request with `{ "cancellationReason": "..." }`, refund the reservation, and reverse provisional commission |
| GET | `/api/v1/wallet/admin/cash-outs` | Admin cash-out queue; destinations are masked |
| POST | `/api/v1/wallet/admin/cash-outs/:id/reject` | Reject and refund a pending request |
| POST | `/api/v1/wallet/admin/cash-outs/:id/process` | Submit a cash-out when a provider adapter exists |
| GET/PATCH | `/api/v1/wallet/admin/settings` | Read and update commission, limits, and paid-post fee |
| GET | `/api/v1/wallet/admin/commissions` | Successful cash-out commission records |
| GET | `/api/v1/wallet/admin/company-account` | Admin-only company commission balance and credit history |
| POST | `/webhooks/stripe` | Signed Stripe event endpoint; `/webhook` remains supported |

Cash-in and cash-out POST bodies accept decimal strings, not floating-point numbers. They require a caller-generated UUID `idempotencyKey`. IDs always come from the authenticated session; wallet reads and cash-out status are scoped to that user.

## Stripe top-ups

Configure `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`, then register `/webhooks/stripe` with Stripe. The webhook must be forwarded with its original raw request body so Stripe signature verification succeeds. Wallet credit is performed only after the signed checkout event is checked for paid status, matching cash-in/user metadata, BDT currency, and the exact expected amount. The checkout success redirect is not payment proof.

Stripe Checkout is attempted in BDT; it can only succeed if Stripe supports BDT for the configured account and payment method. If not, the API returns the provider error and does not credit the wallet. The current checkout uses card payments only. No manual top-up approval workflow is enabled.

## Cash-outs and provider limitation

Cash-out requests store gross amount, commission basis points, commission, and net payout. Gross funds are atomically moved from available to reserved balance, and the commission is provisionally credited to the admin-only company account in the same transaction. Users must provide a 3–500 character cancellation reason; administrators must provide a rejection reason. Either cancellation or rejection releases the full gross reservation and debits the provisional commission exactly once. The cancellation/rejection reason is stored on the request. Provisional company-account entries are not recognized as commission revenue: the separate `CompanyCommission` record is created only after a provider-confirmed successful payout.

**No bKash/Nagad/bank disbursement adapter is configured or implemented.** The process endpoint intentionally returns HTTP 503 instead of claiming success or exposing the encrypted payout destination. Users can cancel while a request remains pending; admins can reject and refund it. Obtain the provider's approved API documentation and credentials before implementing payout submission and signed status callbacks.

## Paid-post publishing fee

Draft creation does not charge a fee. When an admin transitions a paid post to `APPROVED`, the configured fee is debited from the owner's wallet inside the same database transaction as approval. An insufficient balance aborts the approval. The post ID is the unique fee idempotency key, so repeated approval attempts do not charge twice. Free posts are not charged.

## Admin security and audit

Wallet settings and cash-out administration require the existing `ADMIN` role. Payout destinations are encrypted at rest with AES-256-GCM and only the last four characters are returned. Ensure `BETTER_AUTH_SECRET` is kept stable and protected because it derives the encryption key. Administrative rejections and setting changes are written to the wallet audit table.

The company account is an internal ledger, not a live bank, bKash, or Nagad balance. Its balance includes provisional commissions for pending cash-outs and subtracts reversals for canceled or rejected requests. Only the separate successful-commission records represent earned company commission revenue.

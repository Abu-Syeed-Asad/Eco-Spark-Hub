import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { mock, test } from "node:test";
import app from "../src/app";
import { envVars } from "../src/app/config/env.config";
import { prisma } from "../src/app/lib/prisma";
import { payoutProvider } from "../src/app/modules/wallet/payout.provider";
import { walletService } from "../src/app/modules/wallet/wallet.service";
import { jwtUtils } from "../src/app/utils/jwt";
import {
  CashOutStatus,
  ROLE,
  WalletCashInStatus,
} from "../src/generated/prisma/enums";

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

type DispatchResponse = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: () => any;
};

async function dispatchApp(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<DispatchResponse> {
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    req.method = init.method ?? "GET";
    req.url = path;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) {
      headers[k.toLowerCase()] = v;
    }
    const bodyBuffer = init.body ? Buffer.from(init.body, "utf8") : Buffer.alloc(0);
    if (bodyBuffer.length > 0 && !headers["content-length"]) {
      headers["content-length"] = String(bodyBuffer.length);
    }
    req.headers = headers;

    const res = new ServerResponse(req);
    const chunks: Buffer[] = [];
    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    res.write = ((chunk: any, ...rest: any[]) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return originalWrite(chunk, ...rest);
    }) as typeof res.write;
    res.end = ((chunk?: any, ...rest: any[]) => {
      if (chunk && typeof chunk !== "function") {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const result = originalEnd(chunk, ...rest);
      const text = Buffer.concat(chunks).toString("utf8");
      const outHeaders: Record<string, string | string[] | undefined> = {};
      for (const [k, v] of Object.entries(res.getHeaders())) {
        outHeaders[k.toLowerCase()] = v as string | string[] | undefined;
      }
      resolve({
        status: res.statusCode,
        headers: outHeaders,
        text,
        json: () => JSON.parse(text),
      });
      return result;
    }) as typeof res.end;

    res.on("error", reject);
    app(req, res);
    if (bodyBuffer.length > 0) req.push(bodyBuffer);
    req.push(null);
  });
}

function authCookies(userId: string, role: ROLE) {
  const secret = envVars.ACCESS_TOKEN_SECRET;
  const accessToken = jwtUtils.createToken({ userId, role }, secret, "1h");
  const sessionToken = `session-${userId}-${role}`;
  return {
    cookieHeader: `session_token=${sessionToken}; access_token=${accessToken}`,
    sessionRecord: {
      userId,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
      user: {
        id: userId,
        role,
        email: `${userId}@example.com`,
        status: "ACTIVE",
        isDeleted: false,
      },
    },
  };
}

test("API & Security: unauthenticated requests are rejected with 401 and non-admins get 403 on admin routes", async () => {
  const userAuth = authCookies("regular-user", ROLE.USER);
  stub(prisma.session, "findFirst", async ({ where }: any) => {
    if (where?.token === "session-regular-user-USER") return userAuth.sessionRecord;
    return null;
  });

  try {
    const unauthWallet = await dispatchApp("/api/v1/wallet");
    assert.equal(unauthWallet.status, 401);

    const unauthCashOut = await dispatchApp("/api/v1/wallet/cash-out", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(unauthCashOut.status, 401);

    const userOnAdminList = await dispatchApp("/api/v1/wallet/admin/cash-outs", {
      headers: { Cookie: userAuth.cookieHeader },
    });
    assert.equal(userOnAdminList.status, 403);

    const userOnAdminProcess = await dispatchApp(
      "/api/v1/wallet/admin/cash-outs/req-1/process",
      {
        method: "POST",
        headers: { Cookie: userAuth.cookieHeader },
      },
    );
    assert.equal(userOnAdminProcess.status, 403);

    const userOnAdminSettings = await dispatchApp("/api/v1/wallet/admin/settings", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: userAuth.cookieHeader,
      },
      body: JSON.stringify({
        commissionRatePercent: 0,
        minimumCashOutBdt: "1.00",
        maximumCashOutBdt: "1000.00",
        paidPostFeeBdt: "0.00",
      }),
    });
    assert.equal(userOnAdminSettings.status, 403);
  } finally {
    restore();
  }
});

test("Integration: Mobile Banking Cash-In -> AamarPay Callback -> bKash Cash-Out -> Admin Sandbox Payout", async () => {
  const userAuth = authCookies("e2e-user", ROLE.USER);
  const adminAuth = authCookies("e2e-admin", ROLE.ADMIN);
  const originalBkash = envVars.BKASH;
  envVars.BKASH = { ...originalBkash, SANDBOX_MODE: true };
  restores.push(() => {
    envVars.BKASH = originalBkash;
  });
  stub(prisma.session, "findFirst", async ({ where }: any) => {
    if (where?.token === "session-e2e-user-USER") return userAuth.sessionRecord;
    if (where?.token === "session-e2e-admin-ADMIN") return adminAuth.sessionRecord;
    return null;
  });

  let availableBalance = 0n;
  let reservedBalance = 0n;
  let companyBalance = 0n;
  let cashInStatus: WalletCashInStatus = WalletCashInStatus.PENDING;
  let cashOutStatus: CashOutStatus = CashOutStatus.PENDING;
  let storedCiphertext = "";
  let storedProviderRef: string | null = null;
  const cashOutId = "11111111-1111-4111-8111-111111111111";
  const cashInId = "22222222-2222-4222-8222-222222222222";

  stub(prisma, "$transaction", async (cb: any) =>
    typeof cb === "function" ? cb(prisma) : Promise.all(cb),
  );
  stub(prisma.wallet, "upsert", async () => ({
    id: "wallet-e2e",
    userId: "e2e-user",
    availableBalance,
    reservedBalance,
    currency: "BDT",
    createdAt: new Date(),
    updatedAt: new Date(),
  }));
  stub(prisma.user, "findUnique", async () => ({ name: "E2E User", email: "e2e@example.com" }));
  stub(prisma.walletCashIn, "upsert", async () => ({
    id: cashInId,
    userId: "e2e-user",
    walletId: "wallet-e2e",
    amount: 100_000n,
    provider: "AAMARPAY",
    status: cashInStatus,
    createdAt: new Date(),
  }));
  stub(prisma.walletCashIn, "findUnique", async ({ where }: any) => {
    if (where?.id !== cashInId) return null;
    return {
      id: cashInId,
      userId: "e2e-user",
      walletId: "wallet-e2e",
      amount: 100_000n,
      provider: "AAMARPAY",
      status: cashInStatus,
    };
  });
  stub(prisma.walletCashIn, "update", async ({ data }: any) => ({
    id: cashInId,
    amount: 100_000n,
    status: cashInStatus,
    createdAt: new Date(),
    ...data,
  }));
  stub(prisma.walletCashIn, "updateMany", async ({ data }: any) => {
    if (cashInStatus !== WalletCashInStatus.PENDING) return { count: 0 };
    cashInStatus = data.status;
    return { count: 1 };
  });

  stub(prisma.walletCommissionSetting, "upsert", async () => ({
    id: 1,
    commissionRateBps: 500,
    minimumCashOutPoisha: 10_000n,
    maximumCashOutPoisha: 1_000_000n,
    paidPostFeePoisha: 1_000n,
    updatedBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  }));
  stub(prisma.cashOutRequest, "findUnique", async ({ where }: any) => {
    if (where?.id === cashOutId) {
      return {
        id: cashOutId,
        userId: "e2e-user",
        walletId: "wallet-e2e",
        grossAmount: 50_000n,
        commissionRateBps: 500,
        commissionAmount: 2_500n,
        netPayoutAmount: 47_500n,
        payoutMethod: "BKASH",
        payoutAccountCiphertext: storedCiphertext,
        payoutAccountLast4: "5678",
        status: cashOutStatus,
        providerReference: storedProviderRef,
        failureReason: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    }
    return null;
  });
  stub(prisma.cashOutRequest, "create", async ({ data }: any) => {
    storedCiphertext = data.payoutAccountCiphertext;
    cashOutStatus = CashOutStatus.PENDING;
    return {
      id: cashOutId,
      ...data,
      status: cashOutStatus,
      providerReference: null,
      failureReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  });
  stub(prisma.cashOutRequest, "updateMany", async ({ where, data }: any) => {
    if (where.status && where.status !== cashOutStatus) return { count: 0 };
    if (data.status) cashOutStatus = data.status;
    if (data.providerReference) storedProviderRef = data.providerReference;
    return { count: 1 };
  });
  stub(prisma.wallet, "update", async ({ data }: any) => {
    if (data.reservedBalance?.decrement) reservedBalance -= data.reservedBalance.decrement;
    return { id: "wallet-e2e", availableBalance, reservedBalance };
  });
  stub(prisma.walletTransaction, "create", async ({ data }: any) => data);
  stub(prisma.walletTransaction, "updateMany", async () => ({ count: 1 }));
  stub(prisma.companyAccount, "upsert", async () => ({ id: 1 }));
  stub(prisma.companyAccountTransaction, "findUnique", async () => null);
  stub(prisma.companyAccountTransaction, "create", async ({ data }: any) => data);
  stub(prisma.companyCommission, "create", async ({ data }: any) => data);
  stub(prisma.walletAdminAudit, "create", async ({ data }: any) => data);

  stub(prisma, "$queryRaw", async (query: TemplateStringsArray, ...values: bigint[]) => {
    const sql = query[0] ?? "";
    if (sql.includes('"company_accounts"')) {
      const amount = values[0]!;
      const previousBalance = companyBalance;
      companyBalance += sql.includes("+") ? amount : -amount;
      return [{ previousBalance, newBalance: companyBalance }];
    }
    const [amount, reserveDelta] = values;
    if (sql.includes('"availableBalance" -')) {
      if (availableBalance < amount!) return [];
      const previousBalance = availableBalance;
      availableBalance -= amount!;
      reservedBalance += reserveDelta ?? 0n;
      return [{ previousBalance, newBalance: availableBalance }];
    }
    const previousBalance = availableBalance;
    availableBalance += amount!;
    reservedBalance += reserveDelta ?? 0n;
    return [{ previousBalance, newBalance: availableBalance }];
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(url);
    if (urlStr.includes("sandbox.aamarpay.com/jsonpost.php")) {
      return new Response(
        JSON.stringify({
          result: "true",
          payment_url: "https://sandbox.aamarpay.com/paynow/e2e-session",
        }),
        { status: 200 },
      );
    }
    if (urlStr.includes("trxcheck/request.php")) {
      if (urlStr.includes("forged-txn")) {
        return new Response(JSON.stringify({ pay_status: "Failed" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          pay_status: "Successful",
          amount: "1000.00",
          currency: "BDT",
          pg_txnid: "PG_E2E_001",
          payment_type: "bKash",
        }),
        { status: 200 },
      );
    }
    return originalFetch(url, init);
  }) as typeof fetch;

  try {
    // 1. Mobile banking cash-in
    const cashInRes = await dispatchApp("/api/v1/wallet/cash-in", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: userAuth.cookieHeader,
      },
      body: JSON.stringify({
        amountBdt: "1000.00",
        idempotencyKey: "33333333-3333-4333-8333-333333333333",
        channel: "MOBILE_BANKING",
      }),
    });
    assert.equal(cashInRes.status, 201);
    const cashInBody = cashInRes.json();
    assert.equal(
      cashInBody.data.checkoutUrl,
      "https://sandbox.aamarpay.com/paynow/e2e-session",
    );

    // 2. Forged callback is rejected and redirects to failed
    const forgedRes = await dispatchApp("/api/v1/wallet/cash-in/aamarpay/success", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "mer_txnid=forged-txn",
    });
    assert.equal(forgedRes.status, 303);
    assert.match(String(forgedRes.headers.location ?? ""), /\?cashIn=failed$/);
    assert.equal(availableBalance, 0n);

    // 3. Verified AamarPay callback credits wallet
    const successRes = await dispatchApp("/api/v1/wallet/cash-in/aamarpay/success", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `mer_txnid=${cashInId}`,
    });
    assert.equal(successRes.status, 303);
    assert.match(String(successRes.headers.location ?? ""), /\?cashIn=success$/);
    assert.equal(availableBalance, 100_000n);

    // 4. Invalid bKash number is rejected with 400
    const badBkashRes = await dispatchApp("/api/v1/wallet/cash-out", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: userAuth.cookieHeader,
      },
      body: JSON.stringify({
        amountBdt: "500.00",
        idempotencyKey: "44444444-4444-4444-8444-444444444444",
        payoutMethod: "BKASH",
        payoutAccount: "12345",
      }),
    });
    assert.equal(badBkashRes.status, 400);

    // 5. Valid bKash cash-out reserves 500 BDT and hides ciphertext
    const cashOutRes = await dispatchApp("/api/v1/wallet/cash-out", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: userAuth.cookieHeader,
      },
      body: JSON.stringify({
        amountBdt: "500.00",
        idempotencyKey: "55555555-5555-4555-8555-555555555555",
        payoutMethod: "BKASH",
        payoutAccount: "+8801712345678",
      }),
    });
    assert.equal(cashOutRes.status, 201);
    const cashOutBody = cashOutRes.json();
    assert.equal(cashOutBody.data.payoutAccountLast4, "5678");
    assert.equal("payoutAccountCiphertext" in cashOutBody.data, false);
    assert.equal(availableBalance, 50_000n);
    assert.equal(reservedBalance, 50_000n);

    // 6. Admin processes bKash payout (sandbox mode)
    assert.equal(payoutProvider.isConfigured("BKASH"), true);
    const processRes = await dispatchApp(
      `/api/v1/wallet/admin/cash-outs/${cashOutId}/process`,
      {
        method: "POST",
        headers: { Cookie: adminAuth.cookieHeader },
      },
    );
    assert.equal(processRes.status, 200);
    const processBody = processRes.json();
    assert.equal(processBody.data.status, CashOutStatus.COMPLETED);
    assert.match(processBody.data.providerReference, /^BKASH_SANDBOX_/);
    assert.equal(reservedBalance, 0n);
    assert.equal(companyBalance, 2_500n);
  } finally {
    globalThis.fetch = originalFetch;
    restore();
  }
});

test("Security: tampered AES-256-GCM ciphertext fails authentication tag verification", async () => {
  stub(prisma.cashOutRequest, "findUnique", async () => ({
    id: "tampered-req",
    userId: "user-1",
    walletId: "wallet-1",
    grossAmount: 50_000n,
    commissionRateBps: 500,
    commissionAmount: 2_500n,
    netPayoutAmount: 47_500n,
    payoutMethod: "BKASH",
    payoutAccountCiphertext: "v1:AAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB:CCCCCCCCCC",
    payoutAccountLast4: "5678",
    status: CashOutStatus.PENDING,
  }));
  stub(prisma, "$transaction", async (cb: any) => cb(prisma));
  stub(prisma.cashOutRequest, "updateMany", async () => ({ count: 1 }));
  stub(prisma.walletAdminAudit, "create", async ({ data }: any) => data);
  stub(payoutProvider, "isConfigured", () => true);

  try {
    await assert.rejects(
      walletService.processCashOut(
        { userId: "admin-1", email: "admin@example.com", role: ROLE.ADMIN },
        "tampered-req",
      ),
    );
  } finally {
    restore();
  }
});

test("Load: 50 concurrent wallet reads and 20 concurrent bKash cash-outs maintain atomic balance integrity", async () => {
  const userAuth = authCookies("load-user", ROLE.USER);
  stub(prisma.session, "findFirst", async () => userAuth.sessionRecord);

  let availableBalance = 250_000n; // Enough for at most two 100,000 poisha (1,000 BDT) cash-outs
  let reservedBalance = 0n;
  let companyBalance = 0n;
  let seq = 0;

  stub(prisma, "$transaction", async (cb: any) =>
    typeof cb === "function" ? cb(prisma) : Promise.all(cb),
  );
  stub(prisma.wallet, "upsert", async () => ({
    id: "wallet-load",
    userId: "load-user",
    availableBalance,
    reservedBalance,
    currency: "BDT",
    createdAt: new Date(),
    updatedAt: new Date(),
  }));
  stub(prisma.walletCommissionSetting, "upsert", async () => ({
    id: 1,
    commissionRateBps: 500,
    minimumCashOutPoisha: 10_000n,
    maximumCashOutPoisha: 1_000_000n,
    paidPostFeePoisha: 1_000n,
    updatedBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  }));
  stub(prisma.cashOutRequest, "findUnique", async () => null);
  stub(prisma.cashOutRequest, "create", async ({ data }: any) => ({
    id: `load-req-${++seq}`,
    ...data,
    status: CashOutStatus.PENDING,
    providerReference: null,
    failureReason: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  }));
  stub(prisma.walletTransaction, "create", async ({ data }: any) => data);
  stub(prisma.companyAccount, "upsert", async () => ({ id: 1 }));
  stub(prisma.companyAccountTransaction, "findUnique", async () => null);
  stub(prisma.companyAccountTransaction, "create", async ({ data }: any) => data);
  stub(prisma, "$queryRaw", async (query: TemplateStringsArray, ...values: bigint[]) => {
    const sql = query[0] ?? "";
    if (sql.includes('"company_accounts"')) {
      const amount = values[0]!;
      const previousBalance = companyBalance;
      companyBalance += amount;
      return [{ previousBalance, newBalance: companyBalance }];
    }
    const [amount, reserveDelta] = values;
    if (availableBalance < amount!) return [];
    const previousBalance = availableBalance;
    availableBalance -= amount!;
    reservedBalance += reserveDelta ?? 0n;
    return [{ previousBalance, newBalance: availableBalance }];
  });

  try {
    const startedAt = Date.now();
    const readResponses = await Promise.all(
      Array.from({ length: 50 }, () =>
        dispatchApp("/api/v1/wallet", {
          headers: { Cookie: userAuth.cookieHeader },
        }),
      ),
    );
    assert.equal(readResponses.every((r) => r.status === 200), true);

    const cashOutResponses = await Promise.all(
      Array.from({ length: 20 }, (_, i) => {
        const hex = i.toString(16).padStart(12, "0");
        return dispatchApp("/api/v1/wallet/cash-out", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: userAuth.cookieHeader,
          },
          body: JSON.stringify({
            amountBdt: "1000.00",
            idempotencyKey: `66666666-6666-4666-8666-${hex}`,
            payoutMethod: "BKASH",
            payoutAccount: "01712345678",
          }),
        });
      }),
    );
    const elapsedMs = Date.now() - startedAt;

    const createdCount = cashOutResponses.filter((r) => r.status === 201).length;
    const conflictCount = cashOutResponses.filter((r) => r.status === 409).length;
    assert.equal(createdCount, 2);
    assert.equal(conflictCount, 18);
    assert.equal(availableBalance, 50_000n);
    assert.equal(reservedBalance, 200_000n);
    assert.equal(companyBalance, 10_000n);
    assert.equal(elapsedMs < 5000, true);
  } finally {
    restore();
  }
});

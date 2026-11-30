import status from "http-status";
import { envVars } from "../../config/env.config.js";
import { AppError } from "../../error/errorHelpler/AppError.js";
import { formatPoisha } from "./wallet.money.js";

export interface PayoutSubmission {
  requestId: string;
  payoutMethod: string;
  destinationAccount: string;
  amountPoisha: bigint;
  currency: "BDT";
}

export interface PayoutResult {
  providerReference: string;
  status: "COMPLETED" | "PROCESSING";
  rawStatus?: string | undefined;
}

export interface PayoutProvider {
  isConfigured(payoutMethod?: string): boolean;
  submitPayout(input: PayoutSubmission): Promise<PayoutResult>;
}

/** Error raised by a payout provider, distinguishing definitive rejections from ambiguous network failures. */
export class PayoutProviderError extends AppError {
  readonly isDefinitiveFailure: boolean;

  constructor(statusCode: number, message: string, isDefinitiveFailure: boolean) {
    super(statusCode, message);
    this.isDefinitiveFailure = isDefinitiveFailure;
  }
}

export interface BkashConfig {
  BASE_URL?: string | undefined;
  APP_KEY?: string | undefined;
  APP_SECRET?: string | undefined;
  USERNAME?: string | undefined;
  PASSWORD?: string | undefined;
  SANDBOX_MODE?: boolean | undefined;
}

type TokenGrantResponse = {
  id_token?: string;
  expires_in?: number | string;
  statusCode?: string;
  statusMessage?: string;
};

type BkashB2cResponse = {
  trxID?: string;
  transactionStatus?: string;
  statusCode?: string;
  statusMessage?: string;
};

const REQUEST_TIMEOUT_MS = 20_000;

/** Creates a bKash B2C disbursement provider backed by bKash's tokenized payout API. */
export const createBkashPayoutProvider = (
  getConfig: () => BkashConfig = () => envVars.BKASH,
  fetchFn: typeof fetch = fetch,
): PayoutProvider => {
  let cachedToken: { value: string; expiresAtMs: number } | null = null;

  const hasRealCredentials = (cfg: BkashConfig) =>
    Boolean(
      cfg.BASE_URL &&
        cfg.APP_KEY &&
        cfg.APP_SECRET &&
        cfg.USERNAME &&
        cfg.PASSWORD,
    );

  const isSandboxEnabled = (cfg: BkashConfig) =>
    Boolean(cfg.SANDBOX_MODE && envVars.NODE_ENV !== "production");

  const isConfigured = (payoutMethod = "BKASH") => {
    if (payoutMethod !== "BKASH") return false;
    const cfg = getConfig();
    return hasRealCredentials(cfg) || isSandboxEnabled(cfg);
  };

  const requireConfig = () => {
    const cfg = getConfig();
    if (
      !cfg.BASE_URL ||
      !cfg.APP_KEY ||
      !cfg.APP_SECRET ||
      !cfg.USERNAME ||
      !cfg.PASSWORD
    ) {
      throw new AppError(
        status.SERVICE_UNAVAILABLE,
        "bKash payout provider is not configured. No payout was submitted.",
      );
    }
    return {
      baseUrl: cfg.BASE_URL.replace(/\/+$/, ""),
      appKey: cfg.APP_KEY,
      appSecret: cfg.APP_SECRET,
      username: cfg.USERNAME,
      password: cfg.PASSWORD,
    };
  };

  const getToken = async (forceRefresh = false): Promise<string> => {
    if (!forceRefresh && cachedToken && Date.now() < cachedToken.expiresAtMs) {
      return cachedToken.value;
    }

    const cfg = requireConfig();
    let response: Response;
    try {
      response = await fetchFn(`${cfg.baseUrl}/tokenized/checkout/token/grant`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          username: cfg.username,
          password: cfg.password,
        },
        body: JSON.stringify({
          app_key: cfg.appKey,
          app_secret: cfg.appSecret,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new PayoutProviderError(
        status.BAD_GATEWAY,
        "Unable to reach bKash authentication service.",
        true,
      );
    }

    const data = (await response.json().catch(() => ({}))) as TokenGrantResponse;
    if (
      !response.ok ||
      !data.id_token ||
      (data.statusCode && data.statusCode !== "0000")
    ) {
      throw new PayoutProviderError(
        status.BAD_GATEWAY,
        data.statusMessage || "bKash token grant failed.",
        true,
      );
    }

    const expiresInSeconds = Math.max(Number(data.expires_in) || 3600, 120);
    cachedToken = {
      value: data.id_token,
      expiresAtMs: Date.now() + (expiresInSeconds - 60) * 1000,
    };
    return cachedToken.value;
  };

  const executeB2cPayment = async (
    input: PayoutSubmission,
    token: string,
  ): Promise<{ response: Response; data: BkashB2cResponse }> => {
    const cfg = requireConfig();
    let response: Response;
    try {
      response = await fetchFn(
        `${cfg.baseUrl}/tokenized/checkout/payment/b2cPayment`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: token,
            "X-APP-Key": cfg.appKey,
          },
          body: JSON.stringify({
            amount: formatPoisha(input.amountPoisha),
            currency: input.currency,
            receiverMSISDN: input.destinationAccount,
            merchantInvoiceNumber: input.requestId,
          }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
    } catch {
      throw new PayoutProviderError(
        status.GATEWAY_TIMEOUT,
        "bKash payout request timed out or failed to reach the provider. Verify status in bKash before retrying.",
        false,
      );
    }

    const data = (await response.json().catch(() => ({}))) as BkashB2cResponse;
    return { response, data };
  };

  return {
    isConfigured,
    async submitPayout(input: PayoutSubmission): Promise<PayoutResult> {
      if (input.payoutMethod !== "BKASH") {
        throw new PayoutProviderError(
          status.BAD_REQUEST,
          `Payout method ${input.payoutMethod} is not supported by the bKash disbursement provider.`,
          true,
        );
      }
      if (!isConfigured(input.payoutMethod)) {
        throw new AppError(
          status.SERVICE_UNAVAILABLE,
          "bKash payout provider is not configured. No payout was submitted.",
        );
      }

      const cfg = getConfig();
      if (!hasRealCredentials(cfg) && isSandboxEnabled(cfg)) {
        return {
          providerReference: `BKASH_SANDBOX_${Date.now()}_${input.requestId.slice(0, 8)}`,
          status: "COMPLETED",
          rawStatus: "Completed (Sandbox)",
        };
      }

      let token = await getToken();
      let { response, data } = await executeB2cPayment(input, token);

      if (response.status === 401) {
        token = await getToken(true);
        ({ response, data } = await executeB2cPayment(input, token));
      }

      if (
        !response.ok ||
        (data.statusCode && data.statusCode !== "0000") ||
        !data.trxID
      ) {
        throw new PayoutProviderError(
          status.BAD_GATEWAY,
          data.statusMessage || "bKash rejected the cash-out disbursement.",
          true,
        );
      }

      return {
        providerReference: data.trxID,
        status: data.transactionStatus === "Completed" ? "COMPLETED" : "PROCESSING",
        rawStatus: data.transactionStatus,
      };
    },
  };
};

export const payoutProvider: PayoutProvider = createBkashPayoutProvider();

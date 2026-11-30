import type { Request, Response } from "express";
import status from "http-status";
import { catchAsync } from "../../shared/catchAsync.js";
import { sendRespose } from "../../shared/sendRequest.js";
import { AppError } from "../../error/errorHelpler/AppError.js";
import { envVars } from "../../config/env.config.js";
import { parseBdtToPoisha } from "./wallet.money.js";
import { walletService } from "./wallet.service.js";

const getPage = (value: unknown, fallback: number) => {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new AppError(status.BAD_REQUEST, "Page and limit must be positive integers");
  }
  return parsed;
};

const getParam = (value: string | string[] | undefined, name: string) => {
  if (typeof value !== "string" || value.length === 0) {
    throw new AppError(status.BAD_REQUEST, `A valid ${name} is required`);
  }
  return value;
};

const getWallet = catchAsync(async (req: Request, res: Response) => {
  const data = await walletService.getWallet(req.user);
  sendRespose(res, {
    httpStatusCode: status.OK,
    success: true,
    message: "Wallet balance retrieved successfully",
    data,
  });
});

const getTransactions = catchAsync(async (req: Request, res: Response) => {
  const page = getPage(req.query.page, 1);
  const limit = getPage(req.query.limit, 20);
  const result = await walletService.getTransactions(req.user, page, limit);
  sendRespose(res, {
    httpStatusCode: status.OK,
    success: true,
    message: "Wallet transaction history retrieved successfully",
    data: result.data,
    meta: result.meta,
  });
});

const getCashIns = catchAsync(async (req: Request, res: Response) => {
  const data = await walletService.getCashIns(req.user);
  sendRespose(res, {
    httpStatusCode: status.OK,
    success: true,
    message: "Wallet top-up requests retrieved successfully",
    data,
  });
});

const createCashIn = catchAsync(async (req: Request, res: Response) => {
  const { amountBdt, idempotencyKey, channel } = req.body;
  const result = await walletService.createCashIn(
    req.user,
    parseBdtToPoisha(amountBdt),
    idempotencyKey,
    channel,
  );
  sendRespose(res, {
    httpStatusCode: status.CREATED,
    success: true,
    message:
      channel === "MOBILE_BANKING"
        ? "AamarPay mobile banking checkout session created"
        : "Stripe wallet top-up session created",
    data: result,
  });
});

const getAamarPayTxnId = (req: Request) => {
  const raw = req.body?.mer_txnid ?? req.query?.mer_txnid ?? req.body?.tran_id ?? req.query?.tran_id;
  return typeof raw === "string" ? raw.trim() : "";
};

const aamarPaySuccess = async (req: Request, res: Response) => {
  const frontendWallet = `${envVars.FRONTEND_URL.replace(/\/+$/, "")}/dashboard/user/wallet`;
  try {
    await walletService.handleAamarPaySuccess(getAamarPayTxnId(req));
    res.redirect(303, `${frontendWallet}?cashIn=success`);
  } catch {
    res.redirect(303, `${frontendWallet}?cashIn=failed`);
  }
};

const aamarPayFail = async (req: Request, res: Response) => {
  const frontendWallet = `${envVars.FRONTEND_URL.replace(/\/+$/, "")}/dashboard/user/wallet`;
  await walletService.handleAamarPayFailure(getAamarPayTxnId(req)).catch(() => {});
  res.redirect(303, `${frontendWallet}?cashIn=failed`);
};

const aamarPayCancel = async (req: Request, res: Response) => {
  const frontendWallet = `${envVars.FRONTEND_URL.replace(/\/+$/, "")}/dashboard/user/wallet`;
  await walletService.handleAamarPayFailure(getAamarPayTxnId(req)).catch(() => {});
  res.redirect(303, `${frontendWallet}?cashIn=cancelled`);
};

const createCashOut = catchAsync(async (req: Request, res: Response) => {
  const { amountBdt, idempotencyKey, payoutMethod, payoutAccount } = req.body;
  const data = await walletService.createCashOut(
    req.user,
    parseBdtToPoisha(amountBdt),
    payoutMethod,
    payoutAccount,
    idempotencyKey,
  );
  sendRespose(res, {
    httpStatusCode: status.CREATED,
    success: true,
    message: "Cash-out request created and wallet funds reserved",
    data,
  });
});

const getMyCashOuts = catchAsync(async (req: Request, res: Response) => {
  const data = await walletService.getMyCashOuts(req.user);
  sendRespose(res, {
    httpStatusCode: status.OK,
    success: true,
    message: "Your cash-out requests retrieved successfully",
    data,
  });
});

const cancelCashOut = catchAsync(async (req: Request, res: Response) => {
  const { cancellationReason } = req.body;
  const data = await walletService.cancelCashOut(
    req.user,
    getParam(req.params.id, "cash-out request ID"),
    cancellationReason,
  );
  sendRespose(res, {
    httpStatusCode: status.OK,
    success: true,
    message: "Cash-out request canceled and funds returned",
    data,
  });
});

const listAdminCashOuts = catchAsync(async (req: Request, res: Response) => {
  const page = getPage(req.query.page, 1);
  const limit = getPage(req.query.limit, 20);
  const result = await walletService.listAdminCashOuts(page, limit);
  sendRespose(res, {
    httpStatusCode: status.OK,
    success: true,
    message: "Cash-out requests retrieved successfully",
    data: result.data,
    meta: result.meta,
  });
});

const rejectCashOut = catchAsync(async (req: Request, res: Response) => {
  const { failureReason } = req.body;
  const data = await walletService.rejectCashOut(
    req.user,
    getParam(req.params.id, "cash-out request ID"),
    failureReason,
  );
  sendRespose(res, {
    httpStatusCode: status.OK,
    success: true,
    message: "Cash-out rejected and wallet funds returned",
    data,
  });
});

const processCashOut = catchAsync(async (req: Request, res: Response) => {
  const data = await walletService.processCashOut(
    req.user,
    getParam(req.params.id, "cash-out request ID"),
  );
  sendRespose(res, {
    httpStatusCode: status.OK,
    success: true,
    message: "Payout submitted",
    data,
  });
});

const getSettings = catchAsync(async (_req: Request, res: Response) => {
  const data = await walletService.getSettingsForAdmin();
  sendRespose(res, {
    httpStatusCode: status.OK,
    success: true,
    message: "Wallet settings retrieved successfully",
    data,
  });
});

const updateSettings = catchAsync(async (req: Request, res: Response) => {
  const { commissionRatePercent, minimumCashOutBdt, maximumCashOutBdt, paidPostFeeBdt } =
    req.body;
  const data = await walletService.updateSettings(req.user, {
    commissionRatePercent,
    minimumCashOutPoisha: parseBdtToPoisha(minimumCashOutBdt),
    maximumCashOutPoisha: parseBdtToPoisha(maximumCashOutBdt),
    paidPostFeePoisha: parseBdtToPoisha(paidPostFeeBdt),
  });
  sendRespose(res, {
    httpStatusCode: status.OK,
    success: true,
    message: "Wallet settings updated successfully",
    data,
  });
});

const listCommissions = catchAsync(async (req: Request, res: Response) => {
  const page = getPage(req.query.page, 1);
  const limit = getPage(req.query.limit, 20);
  const result = await walletService.listCommissions(page, limit);
  sendRespose(res, {
    httpStatusCode: status.OK,
    success: true,
    message: "Company commissions retrieved successfully",
    data: result.data,
    meta: result.meta,
  });
});

const getCompanyAccount = catchAsync(async (req: Request, res: Response) => {
  const page = getPage(req.query.page, 1);
  const limit = getPage(req.query.limit, 20);
  const data = await walletService.getCompanyAccount(page, limit);
  sendRespose(res, {
    httpStatusCode: status.OK,
    success: true,
    message: "Company commission account retrieved successfully",
    data,
  });
});

export const walletController = {
  getWallet,
  getTransactions,
  getCashIns,
  createCashIn,
  aamarPaySuccess,
  aamarPayFail,
  aamarPayCancel,
  createCashOut,
  getMyCashOuts,
  cancelCashOut,
  listAdminCashOuts,
  rejectCashOut,
  processCashOut,
  getSettings,
  updateSettings,
  listCommissions,
  getCompanyAccount,
};

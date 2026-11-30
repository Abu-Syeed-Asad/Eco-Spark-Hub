import { Router } from "express";
import { ROLE } from "../../../generated/prisma/enums.js";
import { checkAuth } from "../../middleware/checkAuth.js";
import { zodSchemaRequestValidation } from "../../middleware/RequestZodvalidation.js";
import { walletController } from "./wallet.controller.js";
import {
  cashInSchema,
  cashOutSchema,
  commissionSettingsSchema,
} from "./wallet.zodSchema.js";
import { z } from "zod";

const router = Router();
const rejectCashOutSchema = z.object({
  failureReason: z.string().trim().min(3).max(500),
});
const cancelCashOutSchema = z.object({
  cancellationReason: z.string().trim().min(3).max(500),
});

router.get("/", checkAuth(), walletController.getWallet);
router.get("/transactions", checkAuth(), walletController.getTransactions);
router.get("/cash-ins", checkAuth(), walletController.getCashIns);
router.post(
  "/cash-in",
  checkAuth(),
  zodSchemaRequestValidation(cashInSchema),
  walletController.createCashIn,
);
router.post("/cash-in/aamarpay/success", walletController.aamarPaySuccess);
router.get("/cash-in/aamarpay/success", walletController.aamarPaySuccess);
router.post("/cash-in/aamarpay/fail", walletController.aamarPayFail);
router.get("/cash-in/aamarpay/fail", walletController.aamarPayFail);
router.post("/cash-in/aamarpay/cancel", walletController.aamarPayCancel);
router.get("/cash-in/aamarpay/cancel", walletController.aamarPayCancel);
router.get("/cash-out", checkAuth(), walletController.getMyCashOuts);
router.post(
  "/cash-out",
  checkAuth(),
  zodSchemaRequestValidation(cashOutSchema),
  walletController.createCashOut,
);
router.post(
  "/cash-out/:id/cancel",
  checkAuth(),
  zodSchemaRequestValidation(cancelCashOutSchema),
  walletController.cancelCashOut,
);

router.get(
  "/admin/cash-outs",
  checkAuth(ROLE.ADMIN),
  walletController.listAdminCashOuts,
);
router.post(
  "/admin/cash-outs/:id/process",
  checkAuth(ROLE.ADMIN),
  walletController.processCashOut,
);
router.post(
  "/admin/cash-outs/:id/reject",
  checkAuth(ROLE.ADMIN),
  zodSchemaRequestValidation(rejectCashOutSchema),
  walletController.rejectCashOut,
);
router.get(
  "/admin/settings",
  checkAuth(ROLE.ADMIN),
  walletController.getSettings,
);
router.patch(
  "/admin/settings",
  checkAuth(ROLE.ADMIN),
  zodSchemaRequestValidation(commissionSettingsSchema),
  walletController.updateSettings,
);
router.get(
  "/admin/commissions",
  checkAuth(ROLE.ADMIN),
  walletController.listCommissions,
);
router.get(
  "/admin/company-account",
  checkAuth(ROLE.ADMIN),
  walletController.getCompanyAccount,
);

export const walletRouter: Router = router;

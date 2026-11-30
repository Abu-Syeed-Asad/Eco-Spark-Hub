import { Router } from "express";
import { checkAuth } from "../../middleware/checkAuth.js";
import { ROLE } from "../../../generated/prisma/enums.js";
import { paymentController } from "./payment.controller.js";

const router = Router();
router.get("/all-payment", checkAuth(ROLE.ADMIN), paymentController.allPayment);
router.get("/my-payment", checkAuth(), paymentController.myAllPayment);

export const  paymentRoute:Router =router
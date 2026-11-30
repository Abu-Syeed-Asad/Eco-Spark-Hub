import { notificationRouter } from "../modules/notification/notification.route.js";
import { Router } from "express";
import { categoryRouter } from "../modules/category/category.route.js";
import { postRouter } from "../modules/post/post.route.js";
import { authRouter } from "../modules/auth/auth.route.js";
import { commentRouter } from "../modules/comment/comment.route.js";
import { paymentRoute } from "../modules/payment/payment.routes.js";
import { walletRouter } from "../modules/wallet/wallet.route.js";

const router = Router();
router.use("/notifications", notificationRouter);

router.use("/category", categoryRouter);
router.use("/post", postRouter);
router.use("/auth", authRouter);
router.use("/payment",paymentRoute)
router.use("/wallet", walletRouter);
router.use("/comment", commentRouter);

export const index_Router: Router = router;

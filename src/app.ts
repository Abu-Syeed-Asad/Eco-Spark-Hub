import express, {
  type Application,
  type Request,
  type Response,
} from "express";
import path from "path";
import cookieParser from "cookie-parser";
import cors from "cors";
import { index_Router } from "./app/routes/index.js";
import { globalsErrorHandler } from "./app/error/globalErrorHandler.js";
import { notFound } from "./app/middleware/notFount.js";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./app/lib/auth.js";
import { envVars, getAllowedOrigins } from "./app/config/env.config.js";
import { paymentController } from "./app/modules/payment/payment.controller.js";



const app: Application = express();
app.set("view engine", "ejs");
app.set("views", path.resolve(process.cwd(), `src/app/templates`));
app.use(cors({ origin: getAllowedOrigins(), credentials: true }));
app.use(cookieParser());

app.post(
  ["/webhook", "/webhooks/stripe", "/api/v1/webhooks/stripe"],
  express.raw({ type: "application/json" }),
  paymentController.handleStripeEvent,
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.all("/api/auth/*splat", toNodeHandler(auth));

app.use("/api/v1", index_Router);
app.get("/", (req: Request, res: Response) => {
  res.status(201).json({
    success: true,
    message: "server running is perfectly",
  });
});
app.use(globalsErrorHandler);
app.use(notFound);

export default app;

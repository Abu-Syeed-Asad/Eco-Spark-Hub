import { Router } from "express";
import { categoryController } from "./category.controller.js";
import { createCategoryZodSchema, updateCategoryZodSchema } from "./category.zodSchema.js";
import { zodSchemaRequestValidation } from "../../middleware/RequestZodvalidation.js";
import { checkAuth } from "../../middleware/checkAuth.js";
import { ROLE } from "../../../generated/prisma/enums.js";
const router = Router()

router.post(
  "/create",
  checkAuth(ROLE.ADMIN),
  zodSchemaRequestValidation(createCategoryZodSchema),
  categoryController.createCategory,
);
router.get("/show", categoryController.showAllcategory);
router.get("/show-by-id", categoryController.showCategoryById);
router.patch(
  "/update",
  checkAuth(ROLE.ADMIN),
  zodSchemaRequestValidation(updateCategoryZodSchema),
  categoryController.categoryUpdate,
);
router.delete("/delete", checkAuth(ROLE.ADMIN), categoryController.categoryDelete);


export const categoryRouter :Router =router
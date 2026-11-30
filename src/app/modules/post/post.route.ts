import { Router } from "express";
import { postController } from "./post.controller.js";
import { checkAuth } from "../../middleware/checkAuth.js";
import { ROLE } from "../../../generated/prisma/enums.js";
import { zodSchemaRequestValidation } from "../../middleware/RequestZodvalidation.js";
import { postSchema } from "./post.zodvalidation.js";
import { MulterUpload } from "../../config/multer.config.js";

const router = Router();

router.post(
  "/create",
  MulterUpload.single("photo"),
  checkAuth(ROLE.USER, ROLE.ADMIN),
  zodSchemaRequestValidation(postSchema),
  postController.createPost,
);
router.get("/all-post", postController.getallPost);
router.get("/dashbord-post", checkAuth(), postController.dashbordPost);
router.patch(
  "/update/:id",
  MulterUpload.single("photo"),
  checkAuth(ROLE.USER, ROLE.ADMIN),
  postController.updatePost,
);
router.delete(
  "/delete/:id",
  checkAuth(ROLE.USER, ROLE.ADMIN),
  postController.deletePost,
);

router.get("/:id", checkAuth(), postController.specificPost);

export const postRouter: Router = router;

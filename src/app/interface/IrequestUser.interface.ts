import type { ROLE } from "../../generated/prisma/enums.js";

export interface IRequestUser {
  email: string;
  role: ROLE;
  userId: string;
}

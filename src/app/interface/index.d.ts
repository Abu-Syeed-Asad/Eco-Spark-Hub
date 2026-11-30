import type { IRequestUser } from "./IrequestUser.interface.js";


declare global {
  namespace Express {
    interface Request {
      user: IRequestUser;
    }
  }
}

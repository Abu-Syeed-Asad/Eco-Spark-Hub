/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-explicit-any */
import status from "http-status";
import { AppError } from "../../error/errorHelpler/AppError.js";
import { auth } from "../../lib/auth.js";
import type {
  IChangePassword,
  IAdminUserUpdatePayload,
  ILogin,
  IRegister,
  IUserUpdatePayload,
} from "./auth.interface.js";
import { prisma } from "../../lib/prisma.js";
import { tokenUtils } from "../../utils/token.utils.js";
import type { IRequestUser } from "../../interface/IrequestUser.interface.js";
import { FINANCE_SOURCE, USER_STATUS } from "../../../generated/prisma/enums.js";
import { jwtUtils } from "../../utils/jwt.js";
import { envVars } from "../../config/env.config.js";

const userRegistation = async (payload: IRegister) => {
  const data = await auth.api.signUpEmail({
    body: payload,
  });

  if (!data || !data.user) {
    throw new AppError(status.BAD_REQUEST, "user registration failed");
  }
  const accessToken = tokenUtils.getAccessToken({
    userId: data.user.id,
    name: data.user.name,
    email: data.user.email,
    role: data.user.role,
    status: data.user.status,
  });
  const refreshToken = tokenUtils.getRefreshToken({
    userId: data.user.id,
    name: data.user.name,
    email: data.user.email,
    role: data.user.role,
    status: data.user.status,
  });

  return {
    accessToken,
    refreshToken,
    ...data,
  };
};
const userLogin = async (payload: ILogin) => {
  const isExist = await prisma.user.findFirst({
    where: {
      email: payload.email,
    },
  });
  if (!isExist) {
    throw new AppError(status.NOT_FOUND, "User not found ");
  }
  if (isExist && !isExist.emailVerified) {
    throw new AppError(status.BAD_REQUEST, "user not verified ");
  }
  const data = await auth.api.signInEmail({
    body: payload,
  });
  if (!data.user) {
    throw new AppError(status.BAD_REQUEST, "User Login failed");
  }
  const isExistFinanceLog = await prisma.financeLog.findFirst({
    where: {
      userId: isExist.id,
    },
  });
  if (!isExistFinanceLog) {
    const FirstpaymentManagement = await prisma.$transaction(async (tx) => {
      const paymentManagement = await tx.financeLog.create({
        data: {
          userId: isExist.id,
          financeSource: FINANCE_SOURCE.REWORD,
        },
      });
    });
  }
  const accessToken = tokenUtils.getAccessToken({
    userId: data.user.id,
    name: data.user.name,
    email: data.user.email,
    role: data.user.role,
    status: data.user.status,
  });
  const refreshToken = tokenUtils.getRefreshToken({
    userId: data.user.id,
    name: data.user.name,
    email: data.user.email,
    role: data.user.role,
    status: data.user.status,
  });

  return {
    accessToken,
    refreshToken,
    ...data,
  };
};
const getMe = async (payload: IRequestUser) => {
  const isExist = await prisma.user.findUnique({
    where: {
      id: payload.userId,
      email: payload.email,
    },
  });
  if (!isExist) {
    throw new AppError(status.NOT_FOUND, "User not found");
  }
  return isExist;
};
const verifiyEmail = async (email: string, otp: string) => {
  const normalizedEmail = email.trim().toLowerCase();
  const normalizedOtp = otp.trim();
  const result = await auth.api.verifyEmailOTP({
    body: {
      email: normalizedEmail,
      otp: normalizedOtp,
    },
  });
  if (result.status && !result.user.emailVerified) {
    await prisma.user.update({
      where: {
        email: normalizedEmail,
      },
      data: {
        emailVerified: true,
      },
    });
  }
  return result;
};

const resendVerifyEmail = async (email: string) => {
  const normalizedEmail = email.trim().toLowerCase();
  const user = await prisma.user.findUnique({
    where: { email: normalizedEmail },
  });
  if (!user) {
    throw new AppError(status.NOT_FOUND, "user not found");
  }
  if (user.emailVerified) {
    throw new AppError(status.BAD_REQUEST, "Email already verified");
  }

  const result = await auth.api.sendVerificationOTP({
    body: { email: normalizedEmail, type: "email-verification" },
  });

  return result;
};

const changePassword = async (
  payload: IChangePassword,
  sessionToken: string,
) => {
  if (!sessionToken) {
    throw new AppError(status.UNAUTHORIZED, "No session token provided");
  }

  const authHeader = `Bearer ${sessionToken}`;

  const data = await auth.api.getSession({
    headers: new Headers({
      Authorization: authHeader,
    }),
  });

  if (!data) {
    throw new AppError(status.UNAUTHORIZED, "Invalid session token");
  }

  const { currentPassword, newPassword } = payload;
  const result = await auth.api.changePassword({
    body: {
      currentPassword,
      newPassword,
      revokeOtherSessions: true,
    },
    headers: new Headers({
      Authorization: authHeader,
    }),
  });
  const accessToken = tokenUtils.getAccessToken({
    userId: data.user.id,
    name: data.user.name,
    email: data.user.email,
    role: data.user.role,
    status: data.user.status,
  });
  const refreshToken = tokenUtils.getRefreshToken({
    userId: data.user.id,
    name: data.user.name,
    email: data.user.email,
    role: data.user.role,
    status: data.user.status,
  });

  return {
    accessToken,
    refreshToken,
    ...result,
  };
};
const forgetPassword = async (email: string) => {
  const normalizedEmail = email.trim().toLowerCase();
  const isUserExist = await prisma.user.findUnique({
    where: {
      email: normalizedEmail,
    },
  });
  if (!isUserExist) {
    throw new AppError(status.NOT_FOUND, "user not found");
  }
  if (!isUserExist.emailVerified) {
    throw new AppError(status.BAD_REQUEST, "Email not verified");
  }
  if (
    isUserExist.isDeleted ||
    isUserExist.status === USER_STATUS.BLOCK ||
    isUserExist.status === USER_STATUS.DELETE
  ) {
    throw new AppError(status.UNAUTHORIZED, "user is deleted or blocked");
  }
  await auth.api.requestPasswordResetEmailOTP({
    body: {
      email: normalizedEmail,
    },
  });
};
const lotoutUser = async (sessionToken: string) => {
  const result = await auth.api.signOut({
    headers: new Headers({
      Authorization: `Bearer ${sessionToken}`,
    }),
  });
  return result;
};

const restPasswor = async (email: string, otp: string, newPassword: string) => {
  const normalizedEmail = email.trim().toLowerCase();
  const normalizedOtp = otp.trim();
  const isUserExist = await prisma.user.findUnique({
    where: {
      email: normalizedEmail,
    },
  });
  if (!isUserExist) {
    throw new AppError(status.NOT_FOUND, "user not found");
  }
  if (!isUserExist.emailVerified) {
    throw new AppError(status.BAD_REQUEST, "Email not verified");
  }

  if (isUserExist.isDeleted || isUserExist.status === USER_STATUS.DELETE) {
    throw new AppError(status.NOT_FOUND, "User not found");
  }
  try {
    await auth.api.resetPasswordEmailOTP({
      body: {
        email: normalizedEmail,
        otp: normalizedOtp,
        password: newPassword,
      },
    });
  } catch (error) {
    throw new AppError(status.UNAUTHORIZED, "resetpassword error");
  }

  if (isUserExist.needPasswordChange) {
    await prisma.user.update({
      where: {
        id: isUserExist.id,
      },
      data: {
        needPasswordChange: false,
      },
    });
    await prisma.session.deleteMany({
      where: {
        userId: isUserExist.id,
      },
    });
  }
};
const getNewToken = async (refresToken: string, sessionToken: string) => {
  const isSessionTokenExist = await prisma.session.findFirst({
    where: {
      token: sessionToken,
    },
    include: {
      user: true,
    },
  });

  if (!isSessionTokenExist) {
    throw new AppError(status.NOT_FOUND, "session not found ");
  }
  const data = jwtUtils.verifyToken(refresToken, envVars.REFRESH_TOKEN_SECRET);
  if (!data.success && data.error) {
    throw new AppError(status.NOT_FOUND, "token not found ");
  }

  const newAccessToken = tokenUtils.getAccessToken({
    userId: data.user?.id,
    role: data.role,
    name: data.name,
    email: data.email,
    status: data.status,
    isDeleted: data.isDeleted,
    emailVerified: data.emailVerified,
  });

  const newRefreshToken = tokenUtils.getRefreshToken({
    userId: data.userId,
    role: data.role,
    name: data.name,
    email: data.email,
    status: data.status,
    isDeleted: data.isDeleted,
    emailVerified: data.emailVerified,
  });

  const { token } = await prisma.session.update({
    where: {
      token: sessionToken,
    },
    data: {
      token: sessionToken,
      expiresAt: new Date(Date.now() + 60 * 60 * 24 * 7 * 1000),
      updatedAt: new Date(),
    },
  });

  return {
    access_token: newAccessToken,
    refresh_token: newRefreshToken,
    session_token: token,
  };
};
const googleLoginSuccess = async (session: Record<string, any>) => {
  const accessToken = tokenUtils.getAccessToken({
    userId: session.user.id,
    role: session.user.role,
    name: session.user.name,
  });

  const refreshToken = tokenUtils.getRefreshToken({
    userId: session.user.id,
    role: session.user.role,
    name: session.user.name,
  });

  return {
    accessToken,
    refreshToken,
  };
};
const userUpdate = async (
  payload: IUserUpdatePayload,
  userInfo: IRequestUser,
) => {
  if (!userInfo?.userId || !userInfo?.email) {
    throw new AppError(status.UNAUTHORIZED, "User not authenticated");
  }

  const { userId, email } = userInfo;

  const updteUser = await prisma.user.update({
    where: {
      id: userId,
      email,
    },
    data: payload,
  });
  return updteUser;
};
const allUserFromService = async () => {
  const data = prisma.user.findMany();
  return data;
};
const userUpdateByAdmin = async (
  userId: string,
  payload: IAdminUserUpdatePayload,
) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
  });
  if (!user) {
    throw new AppError(status.NOT_FOUND, "User not found");
  }

  const data = { ...payload };
  if (payload.status === USER_STATUS.DELETE) {
    Object.assign(data, {
      isDeleted: true,
      deletedAt: new Date(),
    });
  } else if (
    payload.status === USER_STATUS.ACTIVE ||
    payload.status === USER_STATUS.BLOCK
  ) {
    Object.assign(data, {
      isDeleted: false,
      deletedAt: null,
    });
  }

  return prisma.user.update({
    where: { id: userId },
    data,
  });
};
const userDeleteByAdmin = async (userId: string) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
  });
  if (!user || user.isDeleted) {
    throw new AppError(status.NOT_FOUND, "User not found");
  }

  return prisma.user.update({
    where: { id: userId },
    data: {
      isDeleted: true,
      deletedAt: new Date(),
      status: USER_STATUS.DELETE,
    },
  });
};

export const authService = {
  userRegistation,
  userLogin,
  verifiyEmail,
  getMe,
  changePassword,
  lotoutUser,
  forgetPassword,
  restPasswor,
  resendVerifyEmail,
  getNewToken,
  googleLoginSuccess,
  userUpdate,
  allUserFromService,
  userUpdateByAdmin,
  userDeleteByAdmin,
};

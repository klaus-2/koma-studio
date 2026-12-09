import type { Request } from "express";

import type { AuthTokenPayload } from "./middleware.js";

export const requireAuthUser = (req: Request): AuthTokenPayload => {
  const user = req.authUser;
  if (!user) {
    throw Object.assign(new Error("Authentication required."), { status: 401 });
  }
  return user;
};

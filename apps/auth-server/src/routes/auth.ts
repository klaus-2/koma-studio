import express, { type NextFunction, type Request, type Response } from "express";
import { requireAuthUser } from "../auth/require-user.js";

import { safeTokenEquals, sha256Hex } from "../utils/crypto.js";
import { readHeaderValue } from "../utils/http.js";
import { auth } from "../auth/config.js";
import { buildAuthForwardHeaders } from "../auth/forward-headers.js";
import {
  commitSignInHeaders,
  finalizeAuthenticatedEmailLogin,
  revokeCreatedAuthSession,
} from "../auth/login-completion.js";
import { authenticateBearerToken, issueAccessToken } from "../auth/middleware.js";
import { asyncHandler } from "../http/async-handler.js";
import { resolveBoundSessionId } from "../auth/session-binding.js";
import { normalizeEmail, sanitizeName } from "../auth/validators.js";
import { env, isWebRequest } from "../config/env.js";
import { parseLegalAcceptancePayload } from "../legal/acceptance.js";
import {
  clearFailedLoginAttempts,
  clearUserLock,
  detectLoginAnomaly,
  findUserByEmail,
  getFailedLoginAttempts,
  increaseFailedLoginAttempts,
  isUserLocked,
  lockUserForBruteForce,
  updateUserLoginMeta,
} from "../security/anomaly.js";
import { getClientIp } from "../security/client-ip.js";
import { validatePassword } from "../security/password.js";
import {
  extractDesktopRegistrationSignals,
} from "../security/registration-guard.js";
import {
  dashboardLaunchLimiter,
  forgotPasswordLimiter,
  loginLimiter,
  registerLimiter,
  resetPasswordLimiter,
} from "../security/rate-limiter.js";
import {
  forgotPasswordValidation,
  handleValidationErrors,
  loginValidation,
  preventPathTraversal,
  resetPasswordValidation,
  registerValidation,
} from "../security/waf.js";
import { isEmailDeliveryEnabled } from "../services/email.js";
import { buildBanCheckSignalsForRequest, findActiveBanForSignals } from "../services/ban-enforcement.js";
import { resolveLocaleFromHeaders, tServer } from "../services/server-i18n.js";
import {
  assertDesktopRegistrationPolicy,
  bootstrapOwnerRoleIfNeeded,
  persistRegistrationIdentityWithCompensation,
  recordRegistrationLegalAcceptance,
} from "../services/registration.js";
import { logger } from "../utils/logger.js";

import {
  appendHeaders,
  asObject,
  BRUTE_FORCE_LOCK_MINUTES,
  BRUTE_FORCE_LOCK_THRESHOLD,
  buildAuthenticatedUserResponse,
  buildNormalizedAuthErrorBody,
  DESKTOP_BOOTSTRAP_SECRET_HEADER,
  detectRequestLocale,
  getRequestDesktopDeviceId,
  getRequestDesktopMacFingerprint,
  getUserById,
  jsonParser,
  makeAuthUserResponse,
  betterAuthHandler,
  parseJsonSafely,
  requireNoActiveBan,
  resolveSessionUser,
  sendActiveBanResponse,
  sendHttpErrorResponse,
  sendAuthError,
  sendNormalizedAuthApiError,
  syncUserLocaleIfNeeded,
  urlEncodedParser,
} from "./_shared.js";

export function registerAuthRoutes(app: express.Express): void {
    app.get("/api/auth/config", (_req: Request, res: Response) => {
      return res.status(200).json({
        captchaEnabled: Boolean(env.turnstileSiteKey && env.turnstileSecretKey),
        turnstileSiteKey: env.turnstileSiteKey ?? null,
        emailDeliveryEnabled: isEmailDeliveryEnabled(),
        desktopClientEnforced: env.enforceDesktopClient && !env.devWebLoginAllowed,
      });
    });

    app.post(
      "/api/auth/register",
      jsonParser,
      urlEncodedParser,
      registerLimiter,
      registerValidation,
      handleValidationErrors,
      asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
        const body = asObject(req.body);
        if (!body) {
          return sendAuthError(
            res,
            400,
            { error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.requestBodyInvalid") },
          );
        }

        const email = normalizeEmail(String(body.email ?? ""));
        const password = String(body.password ?? "");
        const name = sanitizeName(typeof body.name === "string" ? body.name : undefined);
        const desktopSignalValidation = extractDesktopRegistrationSignals(req, body);
        const parsedLegalAcceptance = parseLegalAcceptancePayload(
          body.legalAcceptance,
          resolveLocaleFromHeaders(req.headers),
        );
        const ipAddress = getClientIp(req);
        const userAgent = String(req.headers["user-agent"] ?? "unknown");
        const requestBan = await findActiveBanForSignals(
          buildBanCheckSignalsForRequest(req, {
            desktopDeviceId: getRequestDesktopDeviceId(req, body),
            desktopMacFingerprint: getRequestDesktopMacFingerprint(body),
          }),
        );
        if (requestBan) {
          return sendActiveBanResponse(res, "/api/auth/register", requestBan);
        }

        if (!parsedLegalAcceptance.ok) {
          return sendAuthError(res, 400, { error: parsedLegalAcceptance.error });
        }

        const passwordValidation = validatePassword(password);
        if (!passwordValidation.isValid) {
          return sendAuthError(
            res,
            400,
            {
              error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.passwordInvalid"),
              details: passwordValidation.errors,
            },
          );
        }

        const desktopRegistrationEnforced =
          env.enforceDesktopRegistration && !(env.devWebLoginAllowed && isWebRequest(req));
        const policy = await assertDesktopRegistrationPolicy({
          desktopSignalValidation,
          desktopRegistrationEnforced,
          ipAddress,
          userAgent,
        });
        if (!policy.ok) {
          if (policy.reason === "identity-missing" || policy.reason === "identity-invalid") {
            return sendAuthError(
              res,
              403,
              {
                error:
                  policy.reason === "identity-missing"
                    ? tServer(resolveLocaleFromHeaders(req.headers), "auth.error.desktopIdentityRequired")
                    : tServer(resolveLocaleFromHeaders(req.headers), "auth.error.desktopIdentityInvalid"),
                code:
                  policy.reason === "identity-missing"
                    ? "AUTH_DESKTOP_IDENTITY_REQUIRED"
                    : "AUTH_DESKTOP_IDENTITY_INVALID",
              },
            );
          }

          return sendAuthError(
            res,
            403,
            {
              error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.multiAccountBlocked"),
              code: "AUTH_MULTI_ACCOUNT_BLOCKED",
            },
          );
        }

        const requestLocale = detectRequestLocale(req, body);

        try {
          const response = await auth.api.signUpEmail({
            headers: buildAuthForwardHeaders(req.headers),
            body: {
              email,
              password,
              name:
                name ||
                email.split("@")[0] ||
                tServer(resolveLocaleFromHeaders(req.headers), "auth.error.fallbackUserName"),
              locale: requestLocale ?? undefined,
            },
            asResponse: true,
          });

          if (!response.ok) {
            const responsePayload = await parseJsonSafely(response);
            return sendAuthError(
              res,
              response.status,
              buildNormalizedAuthErrorBody(responsePayload, {
                fallbackError: tServer(resolveLocaleFromHeaders(req.headers), "auth.register.finalizeFailed"),
                locale: resolveLocaleFromHeaders(req.headers),
              })
            );
          }

          const payload = await parseJsonSafely(response);
          const createdUserId =
            resolveSessionUser(payload)?.id ?? (await findUserByEmail(email))?.id ?? null;

          if (!createdUserId) {
            return sendAuthError(
              res,
              500,
              {
                error: tServer(resolveLocaleFromHeaders(req.headers), "auth.register.finalizeFailed"),
              },
            );
          }

          const legalOutcome = await recordRegistrationLegalAcceptance({
            userId: createdUserId,
            legalAcceptance: parsedLegalAcceptance.value,
            ipAddress,
            userAgent,
            desktopRegistration: Boolean(policy.identityHashes),
          });
          if (!legalOutcome.ok) {
            return sendAuthError(
              res,
              500,
              {
                error: tServer(resolveLocaleFromHeaders(req.headers), "auth.register.legalAcceptanceFailed"),
              },
            );
          }

          if (policy.identityHashes) {
            const identityOutcome = await persistRegistrationIdentityWithCompensation({
              userId: createdUserId,
              identityHashes: policy.identityHashes,
              ipAddress,
              userAgent,
            });
            if (!identityOutcome.ok) {
              return sendAuthError(
                res,
                403,
                {
                  error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.multiAccountBlocked"),
                  code: "AUTH_MULTI_ACCOUNT_BLOCKED",
                },
              );
            }
          } else {
            const configuredBootstrapSecret = env.desktopBootstrapSecret?.trim();
            const providedSecret = readHeaderValue(
              req.headers[DESKTOP_BOOTSTRAP_SECRET_HEADER],
            );
            const bootstrapAuthorized =
              typeof configuredBootstrapSecret === "string" &&
              configuredBootstrapSecret.length > 0 &&
              typeof providedSecret === "string" &&
              providedSecret.length > 0 &&
              safeTokenEquals(
                sha256Hex(providedSecret),
                sha256Hex(configuredBootstrapSecret),
              );
            if (bootstrapAuthorized) {
              await bootstrapOwnerRoleIfNeeded(createdUserId);
            }
          }

          appendHeaders(response.headers, res);
          return res.status(201).json({
            success: true,
            message: tServer(resolveLocaleFromHeaders(req.headers), "auth.register.success"),
          });
        } catch (error) {
          return next(error);
        }
      }),
    );

    app.post(
      "/api/auth/login",
      jsonParser,
      urlEncodedParser,
      loginLimiter,
      loginValidation,
      handleValidationErrors,
      asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
        const body = asObject(req.body);
        if (!body) {
          return sendAuthError(
            res,
            400,
            { error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.requestBodyInvalid") },
          );
        }

        const email = normalizeEmail(String(body.email ?? ""));
        const password = String(body.password ?? "");
        const rememberMe = body.rememberMe === true;
        const ipAddress = getClientIp(req);
        const userAgent = req.headers["user-agent"] ?? "unknown";

        try {
          const requestLocale = detectRequestLocale(req, body);

          const existingUser = await findUserByEmail(email);
          const requestBan = await findActiveBanForSignals(
            buildBanCheckSignalsForRequest(req, {
              userId: existingUser?.id ?? null,
              desktopDeviceId: getRequestDesktopDeviceId(req, body),
              desktopMacFingerprint: getRequestDesktopMacFingerprint(body),
            }),
          );
          if (requestBan) {
            return sendActiveBanResponse(res, "/api/auth/login", requestBan);
          }
          if (existingUser && isUserLocked(existingUser.accountLockedUntil)) {
            const clientFailedAttempts = await getFailedLoginAttempts(email, ipAddress);
            if (clientFailedAttempts >= BRUTE_FORCE_LOCK_THRESHOLD) {
              return sendAuthError(
                res,
                423,
                {
                  error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.accountLockedAttempts"),
                  code: "AUTH_ACCOUNT_LOCKED",
                  retryAt: existingUser.accountLockedUntil,
                }
              );
            }
          }

          const response = await auth.api.signInEmail({
            headers: buildAuthForwardHeaders(req.headers),
            body: {
              email,
              password,
              rememberMe,
            },
            asResponse: true,
          });

          if (!response.ok) {
            const responsePayload = await parseJsonSafely(response);
            const normalizedAuthError = buildNormalizedAuthErrorBody(responsePayload, {
              fallbackError: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.invalidCredentials"),
              fallbackCode: "AUTH_INVALID_CREDENTIALS",
              locale: resolveLocaleFromHeaders(req.headers),
            });
            const { account: attempts } = await increaseFailedLoginAttempts(email, ipAddress);

            if (existingUser?.id) {
              await updateUserLoginMeta(existingUser.id, ipAddress, false);

              if (attempts >= BRUTE_FORCE_LOCK_THRESHOLD) {
                await lockUserForBruteForce(existingUser.id, BRUTE_FORCE_LOCK_MINUTES);
                return sendAuthError(
                  res,
                  423,
                  {
                    error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.accountLockedSecurity"),
                    code: "AUTH_ACCOUNT_LOCKED",
                  }
                );
              }
            }

            return sendAuthError(
              res,
              401,
              {
                ...normalizedAuthError,
                requiresCaptcha: false,
              }
            );
          }

          const payload = await parseJsonSafely(response);
          const resolvedSessionUser = resolveSessionUser(payload);
          const completion = await finalizeAuthenticatedEmailLogin(
            {
              email,
              ipAddress,
              userAgent: String(userAgent),
              payload,
              userId: resolvedSessionUser?.id ?? null,
              suspiciousError: tServer(resolveLocaleFromHeaders(req.headers), "auth.login.suspicious"),
              suspiciousHint: tServer(resolveLocaleFromHeaders(req.headers), "auth.login.suspiciousHint"),
              successMessage: tServer(resolveLocaleFromHeaders(req.headers), "auth.login.success"),
              requestLocale,
            },
            {
              detectLoginAnomaly,
              clearFailedLoginAttempts,
              clearUserLock,
              updateUserLoginMeta,
              revokeCreatedAuthSession,
              buildSuccessBody: async ({ userId, payload: sessionPayload, requestLocale: locale }) => {
                const signedInUserRow = await getUserById(userId);
                if (!signedInUserRow) {
                  return { user: null, accessToken: null };
                }

                const localeAwareUser = await syncUserLocaleIfNeeded(signedInUserRow, locale);
                const sessionId = await resolveBoundSessionId(sessionPayload, localeAwareUser.id);
                if (!sessionId) {
                  return { user: await buildAuthenticatedUserResponse(localeAwareUser), accessToken: null };
                }

                return {
                  user: await buildAuthenticatedUserResponse(localeAwareUser),
                  accessToken: issueAccessToken({
                    sub: localeAwareUser.id,
                    email: localeAwareUser.email,
                    emailVerified: localeAwareUser.emailVerified,
                    sessionId,
                  }),
                };
              },
            },
          );

          commitSignInHeaders(completion.forwardSignInHeaders, response.headers, res);
          return res.status(completion.status).json(completion.body);
        } catch (error) {
          return next(error);
        }
      }),
    );

    app.post(
      "/api/auth/verify-email",
      jsonParser,
      urlEncodedParser,
      authenticateBearerToken,
      requireNoActiveBan,
      asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
        const authUser = requireAuthUser(req);
        try {
          const requestLocale = detectRequestLocale(req);
          if (!isEmailDeliveryEnabled()) {
            return sendAuthError(res, 503, {
              error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.emailDeliveryUnavailable"),
              code: "AUTH_EMAIL_DELIVERY_UNAVAILABLE",
            });
          }

          const userRow = await getUserById(authUser.sub);
          if (!userRow) {
            return res.status(404).json({ error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.userNotFound") });
          }
          const localeAwareUser = await syncUserLocaleIfNeeded(userRow, requestLocale);

          if (localeAwareUser.emailVerified) {
            return res.status(200).json({
              success: true,
              message: tServer(resolveLocaleFromHeaders(req.headers), "auth.verifyEmail.alreadyConfirmed"),
            });
          }

          const response = await auth.api.sendVerificationEmail({
            headers: buildAuthForwardHeaders(req.headers),
            body: {
              email: localeAwareUser.email,
            },
            asResponse: true,
          });

          if (!response.ok) {
            return sendNormalizedAuthApiError(res, response, {
              fallbackError: tServer(resolveLocaleFromHeaders(req.headers), "auth.verifyEmail.sendFailed"),
              locale: resolveLocaleFromHeaders(req.headers),
            });
          }

          return res.status(200).json({
            success: true,
            message: tServer(resolveLocaleFromHeaders(req.headers), "auth.verifyEmail.sent"),
          });
        } catch (error) {
          return next(error);
        }
      }),
    );

    app.post(
      "/api/auth/confirm-email",
      jsonParser,
      urlEncodedParser,
      asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
        const body = asObject(req.body);
        if (!body) {
          return sendAuthError(res, 400, { error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.requestBodyInvalid") });
        }

        const token = typeof body.token === "string" ? body.token.trim() : "";
        if (!token) {
          return sendAuthError(res, 400, {
            error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.invalidToken"),
            code: "AUTH_INVALID_TOKEN",
          });
        }

        try {
          const response = await auth.api.verifyEmail({
            headers: buildAuthForwardHeaders(req.headers),
            query: {
              token,
            },
            asResponse: true,
          });

          if (!response.ok) {
            return sendNormalizedAuthApiError(res, response, {
              fallbackError: tServer(resolveLocaleFromHeaders(req.headers), "auth.confirmEmail.failed"),
              fallbackCode: "AUTH_INVALID_TOKEN",
              locale: resolveLocaleFromHeaders(req.headers),
            });
          }

          return res.status(200).json({
            success: true,
            message: tServer(resolveLocaleFromHeaders(req.headers), "auth.confirmEmail.success"),
          });
        } catch (error) {
          return next(error);
        }
      }),
    );

    app.post(
      "/api/auth/forgot-password",
      jsonParser,
      urlEncodedParser,
      forgotPasswordLimiter,
      forgotPasswordValidation,
      handleValidationErrors,
      asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
        const body = asObject(req.body);
        if (!body) {
          return sendAuthError(res, 400, { error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.requestBodyInvalid") });
        }

        const email = normalizeEmail(String(body.email ?? ""));
        const requestLocale = detectRequestLocale(req, body);

        try {
          if (!isEmailDeliveryEnabled()) {
            return sendAuthError(res, 503, {
              error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.emailDeliveryUnavailable"),
              code: "AUTH_EMAIL_DELIVERY_UNAVAILABLE",
            });
          }

          const targetUser = await findUserByEmail(email);
          if (targetUser) {
            await syncUserLocaleIfNeeded(targetUser, requestLocale);
          }
          const response = await auth.api.requestPasswordReset({
            headers: buildAuthForwardHeaders(req.headers),
            body: {
              email,
              redirectTo: `${env.appBaseUrl}/#/reset-password`,
            },
            asResponse: true,
          });

          if (!response.ok) {
            return sendNormalizedAuthApiError(res, response, {
              fallbackError: tServer(resolveLocaleFromHeaders(req.headers), "auth.forgotPassword.failed"),
              locale: resolveLocaleFromHeaders(req.headers),
            });
          }

          return res.status(200).json({
            success: true,
            message: tServer(resolveLocaleFromHeaders(req.headers), "auth.forgotPassword.sent"),
          });
        } catch (error) {
          return next(error);
        }
      }),
    );

    app.post(
      "/api/auth/reset-password",
      jsonParser,
      urlEncodedParser,
      resetPasswordLimiter,
      resetPasswordValidation,
      handleValidationErrors,
      asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
        const body = asObject(req.body);
        if (!body) {
          return sendAuthError(res, 400, { error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.requestBodyInvalid") });
        }

        const token = typeof body.token === "string" ? body.token.trim() : "";
        const newPassword = typeof body.password === "string" ? body.password : "";

        const passwordValidation = validatePassword(newPassword);
        if (!passwordValidation.isValid) {
          return sendAuthError(res, 400, {
            error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.passwordInvalid"),
            details: passwordValidation.errors,
          });
        }

        try {
          const response = await auth.api.resetPassword({
            headers: buildAuthForwardHeaders(req.headers),
            body: {
              token,
              newPassword,
            },
            asResponse: true,
          });

          if (!response.ok) {
            return sendNormalizedAuthApiError(res, response, {
              fallbackError: tServer(resolveLocaleFromHeaders(req.headers), "auth.resetPassword.failed"),
              locale: resolveLocaleFromHeaders(req.headers),
            });
          }

          return res.status(200).json({
            success: true,
            message: tServer(resolveLocaleFromHeaders(req.headers), "auth.resetPassword.success"),
          });
        } catch (error) {
          return next(error);
        }
      }),
    );

    app.get("/api/auth/session", asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
      try {
        const sessionResult = await auth.api.getSession({
          headers: buildAuthForwardHeaders(req.headers, {
            includeCookie: true,
          }),
        });

        const sessionUser = resolveSessionUser(sessionResult);
        if (!sessionUser) {
          return sendAuthError(
            res,
            401,
            {
              error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.notAuthenticated"),
              code: "AUTH_SESSION_REQUIRED",
            }
          );
        }

        const userRow = await getUserById(sessionUser.id);
        if (!userRow) {
          return sendAuthError(
            res,
            401,
            {
              error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.userNotFound"),
              code: "AUTH_SESSION_REQUIRED",
            }
          );
        }

        const activeBan = await findActiveBanForSignals(
          buildBanCheckSignalsForRequest(req, {
            userId: sessionUser.id,
            desktopDeviceId: getRequestDesktopDeviceId(req),
          }),
        );
        if (activeBan) {
          return sendActiveBanResponse(res, "/api/auth/session", activeBan);
        }

        const normalizedUser = userRow;
        const localeAwareUser = await syncUserLocaleIfNeeded(
          normalizedUser,
          detectRequestLocale(req),
        );

        const sessionId = await resolveBoundSessionId(sessionResult, localeAwareUser.id);
        if (!sessionId) {
          return sendAuthError(
            res,
            401,
            {
              error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.sessionRequired"),
              code: "AUTH_SESSION_REQUIRED",
            },
          );
        }

        const accessToken = issueAccessToken({
          sub: localeAwareUser.id,
          email: localeAwareUser.email,
          emailVerified: localeAwareUser.emailVerified,
          sessionId,
        });

        return res.status(200).json({
          user: await buildAuthenticatedUserResponse(localeAwareUser),
          accessToken,
        });
      } catch (error) {
        return next(error);
      }
    }));

    app.post(
      "/api/auth/dashboard/launch",
      jsonParser,
      urlEncodedParser,
      dashboardLaunchLimiter,
      (req: Request, res: Response) => {
        logger.warn("Blocked web dashboard launch attempt", {
          ipAddress: getClientIp(req),
          userAgent: req.headers["user-agent"] ?? "unknown",
        });
        return res.status(403).json({
          error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.desktopClientRequired"),
          code: "WEB_DASHBOARD_DISABLED",
        });
      },
    );

    app.post(
      "/api/auth/dashboard/consume-launch",
      jsonParser,
      urlEncodedParser,
      dashboardLaunchLimiter,
      (req: Request, res: Response) => {
        logger.warn("Blocked web dashboard consume attempt", {
          ipAddress: getClientIp(req),
          userAgent: req.headers["user-agent"] ?? "unknown",
        });
        return res.status(403).json({
          error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.desktopClientRequired"),
          code: "WEB_DASHBOARD_DISABLED",
        });
      },
    );

    app.get("/api/auth/verify", authenticateBearerToken, requireNoActiveBan, asyncHandler(async (req: Request, res: Response) => {
      const userRow = await getUserById(requireAuthUser(req).sub);
      if (!userRow) {
        return res.status(401).json({
          error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.invalidToken"),
          code: "AUTH_INVALID_TOKEN",
        });
      }

      const normalizedUser = userRow;
      return res.json(await buildAuthenticatedUserResponse(normalizedUser));
    }));

    app.post(
      "/api/auth/locale",
      jsonParser,
      urlEncodedParser,
      authenticateBearerToken,
      requireNoActiveBan,
      asyncHandler(async (req: Request, res: Response) => {
        const authUser = req.authUser;
        if (!authUser?.sub) {
          return res.status(401).json({
            error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.notAuthenticated"),
            code: "AUTH_SESSION_REQUIRED",
          });
        }

        const body = asObject(req.body);
        const locale = detectRequestLocale(req, body);
        if (!locale) {
          return res.status(400).json({
            error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.localeInvalid"),
            code: "AUTH_INVALID_LOCALE",
          });
        }

        const userRow = await getUserById(authUser.sub);
        if (!userRow) {
          return res.status(404).json({
            error: tServer(resolveLocaleFromHeaders(req.headers), "auth.error.userNotFound"),
            code: "AUTH_INVALID_TOKEN",
          });
        }

        const updated = await syncUserLocaleIfNeeded(userRow, locale);
        return res.status(200).json({
          success: true,
          locale: updated.locale,
        });
      }),
    );

}

export function registerAuthFallbackRoutes(app: express.Express): void {
    app.post("/api/auth/sign-in/email", (_req: Request, res: Response) => {
      res.status(404).json({ error: tServer(resolveLocaleFromHeaders(_req.headers), "auth.error.loginRouteHint") });
    });

    app.post("/api/auth/sign-up/email", (_req: Request, res: Response) => {
      res.status(404).json({ error: tServer(resolveLocaleFromHeaders(_req.headers), "auth.error.registerRouteHint") });
    });

    app.all(
      "/api/auth/*",
      preventPathTraversal,
      jsonParser,
      urlEncodedParser,
      asyncHandler(async (req: Request, res: Response) => {
        await betterAuthHandler(req, res);
      }),
    );

    app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
      sendHttpErrorResponse(error, req, res, next);
    });

}

import type { NextFunction, Request, Response } from "express";

/**
 * Express 4 route or middleware that may return a response, call `next`, or
 * reject. Express 4 does not catch a rejected promise from an async handler,
 * and Node 22 turns that rejection into a process crash.
 */
export type AsyncRouteHandler = (
  req: Request,
  res: Response,
  next: NextFunction,
) => Promise<unknown>;

export type ExpressAsyncMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction,
) => void;

/**
 * Forwards a synchronous throw or rejected promise to the error middleware
 * (`sendHttpErrorResponse`). A resolved value is ignored: handlers still send
 * the response or call `next` themselves, including localized 400/403/404
 * mappings inside their own try/catch.
 */
export const asyncHandler =
  (handler: AsyncRouteHandler): ExpressAsyncMiddleware =>
  (req, res, next): void => {
    try {
      Promise.resolve(handler(req, res, next)).catch((error: unknown) => {
        next(error);
      });
    } catch (error: unknown) {
      next(error);
    }
  };

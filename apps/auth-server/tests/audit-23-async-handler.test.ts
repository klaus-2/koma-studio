import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import express from "express";

import { asyncHandler } from "../src/http/async-handler.ts";
import { sendHttpErrorResponse } from "../src/routes/_shared.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

test("asyncHandler turns a rejected route into the 500 JSON envelope without unhandledRejection", async () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown): void => {
    rejections.push(reason);
  };
  process.on("unhandledRejection", onRejection);

  const app = express();
  app.get(
    "/boom",
    asyncHandler(async () => {
      throw new Error("route exploded");
    }),
  );
  app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    sendHttpErrorResponse(error, req, res, next);
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => resolve());
    server.listen(0, "127.0.0.1");
  });

  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Unexpected test server address");
    }
    const info: AddressInfo = address;
    const response = await fetch(`http://127.0.0.1:${info.port}/boom`);
    const payload: unknown = await response.json();
    assert.equal(response.status, 500);
    assert.equal(isRecord(payload), true);
    assert.equal(typeof (isRecord(payload) ? payload.error : null), "string");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(rejections, []);
  } finally {
    process.off("unhandledRejection", onRejection);
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
      server.closeIdleConnections();
    });
  }
});

test("asyncHandler forwards synchronous throws directly to next(error)", async () => {
  const syncBoom = new Error("synchronous failure");
  let forwardedDirectly: unknown = null;

  const throwingHandler = (): Promise<unknown> => {
    throw syncBoom;
  };
  const wrapped = asyncHandler(throwingHandler);

  const app = express();
  app.get("/sync-boom", (req, res, next) => {
    wrapped(req, res, (err?: unknown) => {
      forwardedDirectly = err;
      next(err);
    });
  });
  app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    sendHttpErrorResponse(error, req, res, next);
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => resolve());
    server.listen(0, "127.0.0.1");
  });

  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Unexpected test server address");
    }
    const info: AddressInfo = address;
    const response = await fetch(`http://127.0.0.1:${info.port}/sync-boom`);
    assert.equal(response.status, 500);
    assert.equal(forwardedDirectly, syncBoom);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
      server.closeIdleConnections();
    });
  }
});

import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import express, { type NextFunction, type Request, type Response } from "express";

import { sendHttpErrorResponse } from "../src/routes/_shared.js";
import { withLoopbackApp } from "./http-test-app.js";

const oversizedJson = JSON.stringify({ pad: "x".repeat(1_200_000) });

const readErrorField = async (response: globalThis.Response): Promise<string | null> => {
  const payload: unknown = await response.json();
  if (typeof payload === "object" && payload !== null && "error" in payload && typeof payload.error === "string") {
    return payload.error;
  }
  return null;
};

test("real auth routes reject oversized JSON payloads with 413", async () => {
  await withLoopbackApp(async (app) => {
    const oversizedLogin = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversizedJson,
    });
    assert.equal(oversizedLogin.status, 413);
    assert.equal(await readErrorField(oversizedLogin), "Request body too large.");

    const oversizedSession = await fetch(`${app.baseUrl}/api/auth/get-session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversizedJson,
    });
    assert.equal(oversizedSession.status, 413);
    assert.equal(await readErrorField(oversizedSession), "Request body too large.");
  });
});

test("real auth routes reject malformed JSON payloads with 400 without leaking parser internals", async () => {
  await withLoopbackApp(async (app) => {
    const malformedLogin = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    assert.equal(malformedLogin.status, 400);
    const loginError = await readErrorField(malformedLogin);
    assert.ok(loginError && loginError.length > 0);
    assert.ok(!loginError.includes("SyntaxError"));

    const malformedSession = await fetch(`${app.baseUrl}/api/auth/get-session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    assert.equal(malformedSession.status, 400);
    const sessionError = await readErrorField(malformedSession);
    assert.ok(sessionError && sessionError.length > 0);
    assert.ok(!sessionError.includes("SyntaxError"));
  });
});

test("sendHttpErrorResponse masks unexpected errors as 500 and delegates when headers are already sent", async () => {
  const app = express();
  let delegatedAfterHeadersSent: unknown = null;

  app.get("/internal-syntax-error", (_req, _res, next) => {
    next(new SyntaxError("internal secret parser detail"));
  });

  app.get("/after-headers", (_req, res, next) => {
    res.status(200);
    res.write("partial-body");
    next(new Error("late failure after write"));
  });

  app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    sendHttpErrorResponse(error, req, res, next);
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    delegatedAfterHeadersSent = error;
    res.end();
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Unexpected server address");
    }
    const info: AddressInfo = address;
    const baseUrl = `http://127.0.0.1:${info.port}`;

    const internalResponse = await fetch(`${baseUrl}/internal-syntax-error`);
    assert.equal(internalResponse.status, 500);
    const internalError = await readErrorField(internalResponse);
    assert.ok(internalError && internalError.length > 0);
    assert.ok(!internalError.includes("internal secret parser detail"));

    const afterHeadersResponse = await fetch(`${baseUrl}/after-headers`);
    assert.equal(afterHeadersResponse.status, 200);
    assert.equal(await afterHeadersResponse.text(), "partial-body");
    assert.ok(delegatedAfterHeadersSent instanceof Error);
    assert.equal(delegatedAfterHeadersSent.message, "late failure after write");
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

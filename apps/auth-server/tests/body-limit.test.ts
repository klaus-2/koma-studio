import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import express from "express";

test("1 MB jsonParser rejects oversized /api/auth/* payloads with 413", async () => {
  const app = express();
  const jsonParser = express.json({ limit: "1mb" });
  app.all("/api/auth/*", jsonParser, (_req, res) => {
    res.status(200).json({ ok: true });
  });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const errObj =
      typeof error === "object" && error !== null
        ? (error as { status?: unknown; statusCode?: unknown; type?: unknown })
        : null;
    const status =
      typeof errObj?.status === "number"
        ? errObj.status
        : typeof errObj?.statusCode === "number"
          ? errObj.statusCode
          : 500;
    if (status === 413 || errObj?.type === "entity.too.large") {
      res.status(413).json({ error: "Request body too large." });
      return;
    }
    res.status(500).json({ error: "Internal error" });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Unexpected server address");
    }
    const oversizedBody = JSON.stringify({ pad: "x".repeat(1_200_000) });
    const response = await fetch(`http://127.0.0.1:${addr.port}/api/auth/get-session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversizedBody,
    });
    assert.equal(response.status, 413);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

import http from "node:http";
import type { AddressInfo } from "node:net";

import { createApp, type CreateAppOptions } from "../src/routes/index.js";

export interface ListeningTestApp {
  baseUrl: string;
  close: () => Promise<void>;
}

export const listenOnLoopback = async (
  options: CreateAppOptions = {},
): Promise<ListeningTestApp> => {
  const server = http.createServer(createApp(options));
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Unexpected server address");
  }

  const info: AddressInfo = address;
  return {
    baseUrl: `http://127.0.0.1:${info.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
        server.closeIdleConnections();
      }),
  };
};

export const withLoopbackApp = async (
  run: (app: ListeningTestApp) => Promise<void>,
  options: CreateAppOptions = {},
): Promise<void> => {
  const app = await listenOnLoopback(options);
  try {
    await run(app);
  } finally {
    await app.close();
  }
};

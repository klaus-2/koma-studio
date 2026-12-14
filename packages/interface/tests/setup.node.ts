import { afterEach, vi } from "vitest";

import { installErrorEventPolyfill } from "./errorEventPolyfill";

// Node 22 exposes Event and MessageEvent, but not ErrorEvent.
installErrorEventPolyfill();

afterEach(() => {
  vi.clearAllMocks();
});

// Mock @tauri-apps/api/core invoke globally; tests can override per case.
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
  isTauri: vi.fn(() => false),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => undefined),
  emit: vi.fn(async () => undefined),
}));

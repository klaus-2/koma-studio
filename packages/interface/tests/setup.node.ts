import { afterEach, vi } from "vitest";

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

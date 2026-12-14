import { describe, expect, it, vi } from "vitest";

import {
  installErrorEventPolyfill,
  NodeErrorEvent,
} from "../../tests/errorEventPolyfill";
import type { ErrorEventHost } from "../../tests/errorEventPolyfill";

function existingErrorEvent(type: string): never {
  throw new Error(type);
}

describe("node ErrorEvent polyfill", () => {
  it("exposes an Event with message, filename, lineno, colno, error, and preventDefault", () => {
    const cause = new Error("boom");
    const event = new globalThis.ErrorEvent("error", {
      message: "poisoned",
      filename: "worker.js",
      lineno: 12,
      colno: 3,
      error: cause,
      cancelable: true,
    });

    expect(event).toBeInstanceOf(Event);
    expect(event).toBeInstanceOf(globalThis.ErrorEvent);
    expect(event.type).toBe("error");
    expect(event.message).toBe("poisoned");
    expect(event.filename).toBe("worker.js");
    expect(event.lineno).toBe(12);
    expect(event.colno).toBe(3);
    expect(event.error).toBe(cause);
    expect(event.defaultPrevented).toBe(false);
    event.preventDefault();
    expect(event.defaultPrevented).toBe(true);
  });

  it("installs NodeErrorEvent only on a host that lacks it, preserving the descriptor and ErrorEventInit", () => {
    const host: ErrorEventHost = {};
    expect(installErrorEventPolyfill(host)).toBe(true);
    expect(host.ErrorEvent).toBe(NodeErrorEvent);
    expect(Object.getOwnPropertyDescriptor(host, "ErrorEvent")).toEqual({
      value: NodeErrorEvent,
      writable: true,
      enumerable: false,
      configurable: true,
    });

    const cause = new Error("boom");
    const event = new NodeErrorEvent("error", {
      message: "poisoned",
      filename: "pool.js",
      lineno: 9,
      colno: 4,
      error: cause,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    expect(event).toBeInstanceOf(Event);
    expect(event.message).toBe("poisoned");
    expect(event.filename).toBe("pool.js");
    expect(event.lineno).toBe(9);
    expect(event.colno).toBe(4);
    expect(event.error).toBe(cause);
    expect(event.bubbles).toBe(true);
    expect(event.cancelable).toBe(true);
    expect(event.composed).toBe(true);
    expect(event.defaultPrevented).toBe(false);
    event.preventDefault();
    expect(event.defaultPrevented).toBe(true);

    const defaults = new NodeErrorEvent("error");
    expect(defaults.message).toBe("");
    expect(defaults.filename).toBe("");
    expect(defaults.lineno).toBe(0);
    expect(defaults.colno).toBe(0);
    expect(defaults.error).toBeNull();
    expect(defaults.bubbles).toBe(false);
    expect(defaults.cancelable).toBe(false);
    expect(defaults.composed).toBe(false);
    defaults.preventDefault();
    expect(defaults.defaultPrevented).toBe(false);

    const falsy = new NodeErrorEvent("error", {
      message: "",
      filename: "",
      lineno: 0,
      colno: 0,
      error: 0,
    });
    expect(falsy.message).toBe("");
    expect(falsy.filename).toBe("");
    expect(falsy.lineno).toBe(0);
    expect(falsy.colno).toBe(0);
    expect(falsy.error).toBe(0);
  });

  it("does not replace an ErrorEvent that is already present", () => {
    const host: ErrorEventHost = {};
    Object.defineProperty(host, "ErrorEvent", {
      value: existingErrorEvent,
      writable: true,
      enumerable: false,
      configurable: true,
    });

    expect(installErrorEventPolyfill(host)).toBe(false);
    expect(host.ErrorEvent).toBe(existingErrorEvent);
  });

  it("survives vi.unstubAllGlobals because it is not installed through vi.stubGlobal", () => {
    const installed = globalThis.ErrorEvent;
    vi.unstubAllGlobals();
    expect(globalThis.ErrorEvent).toBe(installed);

    vi.stubGlobal("ErrorEvent", function StubbedErrorEvent() {
      return undefined;
    });
    try {
      expect(globalThis.ErrorEvent).not.toBe(installed);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(globalThis.ErrorEvent).toBe(installed);
    expect(new globalThis.ErrorEvent("error", { message: "kept" }).message).toBe(
      "kept",
    );
  });
});

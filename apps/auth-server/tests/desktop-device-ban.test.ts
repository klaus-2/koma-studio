import assert from "node:assert/strict";
import test from "node:test";

import { DESKTOP_DEVICE_ID_HEADER } from "@koma/types/desktopSession";

import { env } from "../src/config/env.ts";
import {
  getRequestDesktopDeviceId,
  isDesktopCaptchaBypassRequest,
  type DesktopDeviceIdRequest,
} from "../src/routes/_shared.ts";
import { banMatchesSignals, collectBanTargetHashes } from "../src/services/bans.ts";
import {
  buildBanCheckSignalsForRequest,
  type BanCheckRequest,
} from "../src/services/ban-enforcement.ts";
import { computeDesktopHwidHmac } from "../src/services/desktop-session.ts";
import { withLoopbackApp } from "./http-test-app.ts";

const DEVICE_ID = "hwid-device-01";

const headerRequest = (
  headers: Record<string, string | undefined>,
): DesktopDeviceIdRequest => ({ headers });

const banRequest = (headers: Record<string, string | undefined>): BanCheckRequest => ({
  headers,
  ip: "203.0.113.10",
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

test("getRequestDesktopDeviceId reads a safe header or body id and rejects the rest", () => {
  const fromHeader = getRequestDesktopDeviceId(
    headerRequest({ [DESKTOP_DEVICE_ID_HEADER]: ` ${DEVICE_ID} ` }),
    { desktopDeviceId: "body-device-01" },
  );
  assert.equal(fromHeader, DEVICE_ID);

  const fromBody = getRequestDesktopDeviceId(headerRequest({}), {
    desktopDeviceId: " body-device-01 ",
  });
  assert.equal(fromBody, "body-device-01");

  assert.equal(
    getRequestDesktopDeviceId(headerRequest({ [DESKTOP_DEVICE_ID_HEADER]: "short" }), {
      desktopDeviceId: "also-valid-01",
    }),
    "also-valid-01",
  );
  assert.equal(
    getRequestDesktopDeviceId(headerRequest({ [DESKTOP_DEVICE_ID_HEADER]: "has spaces here" }), null),
    null,
  );
  assert.equal(
    getRequestDesktopDeviceId(headerRequest({}), { desktopDeviceId: 12 }),
    null,
  );
});

test("buildBanCheckSignalsForRequest hashes the desktop device id the same way device rows do", () => {
  const signals = buildBanCheckSignalsForRequest(banRequest({}), {
    userId: "user-1",
    desktopDeviceId: DEVICE_ID,
  });
  const expectedHmac = computeDesktopHwidHmac(DEVICE_ID);

  assert.equal(signals.desktopHwidHmac, expectedHmac);
  assert.equal(expectedHmac.length, 64);
  assert.equal(
    banMatchesSignals(
      { targetType: "desktop_hwid", targetHash: expectedHmac },
      signals,
    ),
    true,
  );
  assert.equal(
    banMatchesSignals(
      { targetType: "desktop_hwid", targetHash: computeDesktopHwidHmac("other-device-9") },
      signals,
    ),
    false,
  );

  const empty = buildBanCheckSignalsForRequest(banRequest({}), {
    desktopDeviceId: "   ",
  });
  assert.equal(empty.desktopHwidHmac, null);

  const invalid = buildBanCheckSignalsForRequest(banRequest({}), {
    desktopDeviceId: "short",
  });
  assert.equal(invalid.desktopHwidHmac, null);

  const spaced = buildBanCheckSignalsForRequest(banRequest({}), {
    desktopDeviceId: "has spaces here",
  });
  assert.equal(spaced.desktopHwidHmac, null);
});

test("collectBanTargetHashes includes multiple desktop devices and deduplicates hashes", () => {
  const primaryHash = computeDesktopHwidHmac("primary-device-01");
  const travelHash = computeDesktopHwidHmac("travel-device-02");

  const hwidTargets = collectBanTargetHashes("account_hwid", "user-1", [
    { identityType: "desktop_hwid", identityHash: primaryHash },
    { identityType: "desktop_hwid", identityHash: primaryHash },
    { identityType: "desktop_hwid", identityHash: travelHash },
    { identityType: "desktop_hwid", identityHash: "" },
    { identityType: "desktop_mac", identityHash: "mac-hash-1" },
  ]);
  assert.deepEqual(hwidTargets, [
    { targetType: "account", targetHash: "user-1" },
    { targetType: "desktop_hwid", targetHash: primaryHash },
    { targetType: "desktop_hwid", targetHash: travelHash },
  ]);

  const accountOnlyTargets = collectBanTargetHashes("account_only", "user-1", [
    { identityType: "desktop_hwid", identityHash: primaryHash },
    { identityType: "desktop_hwid", identityHash: travelHash },
  ]);
  assert.deepEqual(accountOnlyTargets, [{ targetType: "account", targetHash: "user-1" }]);
});

test("a spoofed desktop device id does not bypass captcha", () => {
  const request = headerRequest({
    [DESKTOP_DEVICE_ID_HEADER]: DEVICE_ID,
    "x-desktop-app-version": "1.2.3",
  });
  assert.equal(
    isDesktopCaptchaBypassRequest(request, { desktopDeviceId: DEVICE_ID }),
    false,
  );
});

test("x-koma-admin-client does not bypass desktop client enforcement", async () => {
  const previousEnforceDesktopClient = env.enforceDesktopClient;
  env.enforceDesktopClient = true;
  try {
    await withLoopbackApp(async (app) => {
      const response = await fetch(`${app.baseUrl}/api/feed/posts`, {
        headers: { "x-koma-admin-client": "web-admin" },
      });
      assert.equal(response.status, 403);
      const payload: unknown = await response.json();
      assert.equal(isRecord(payload), true);
      if (isRecord(payload)) {
        assert.equal(payload.code, "DESKTOP_CLIENT_REQUIRED");
      }
    });
  } finally {
    env.enforceDesktopClient = previousEnforceDesktopClient;
  }
});

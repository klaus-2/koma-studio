/**
 * The hardware-profile catalog is duplicated by necessity: the build pipeline
 * needs it in JavaScript (`scripts/lib/hardware-profiles.mjs`) and the runtime
 * DLL repair needs it in Python (`packages/mini-backend/scripts/ensure-mini-deps.py`). Nothing in
 * either language can import the other, so the only protection against the two
 * drifting apart is this test, which parses the Python map out of the source
 * and compares it entry-for-entry with the JavaScript one.
 *
 * A drift here is not cosmetic: it means an installer built for a profile the
 * runtime cannot repair, or vice versa.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
    DEFAULT_PROFILE,
    HARDWARE_PROFILES,
    PLATFORM_KEYS,
    PROFILE_IDS,
    findProfile,
    normalizeProfile,
    platformKeyFromNodePlatform,
    profilesForPlatform,
    pythonSystemNameFor,
    resolveProfileRequirements,
} from "../../scripts/lib/hardware-profiles.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** `("profile", "System"): "file.txt"` pairs out of the Python source. */
const parsePythonProfileRequirements = (): Map<string, string> => {
    // The canonical copy lives in the shared backend package
    const source = fs.readFileSync(
        path.join(repoRoot, "..", "..", "packages", "mini-backend", "scripts", "ensure-mini-deps.py"),
        "utf8",
    );
    const start = source.indexOf("PROFILE_REQUIREMENTS");
    expect(start, "PROFILE_REQUIREMENTS not found in ensure-mini-deps.py").toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf("\n}", start));

    const entries = new Map<string, string>();
    const pattern = /\(\s*"([^"]+)"\s*,\s*"([^"]+)"\s*\)\s*:\s*"([^"]+)"/g;
    for (const [, profileId, systemName, requirementsFile] of body.matchAll(pattern)) {
        if (!profileId || !systemName || !requirementsFile) continue;
        entries.set(`${profileId}|${systemName}`, requirementsFile);
    }
    return entries;
};

/** The JS catalog flattened into the same `profile|System` keying. */
const flattenJsCatalog = (): Map<string, string> => {
    const entries = new Map<string, string>();
    for (const profile of HARDWARE_PROFILES) {
        for (const platformKey of PLATFORM_KEYS) {
            const relativePath = profile.requirements[platformKey];
            if (!relativePath) continue;
            entries.set(`${profile.id}|${pythonSystemNameFor(platformKey)}`, relativePath);
        }
    }
    return entries;
};

describe("hardware profile catalog", () => {
    it("points every profile at a requirements file that exists", () => {
        for (const platformKey of PLATFORM_KEYS) {
            for (const profile of profilesForPlatform(platformKey)) {
                const { relativePath } = resolveProfileRequirements(profile.id, platformKey);
                const absolute = path.join(repoRoot, "..", "..", "packages", "mini-backend", relativePath);
                expect(fs.existsSync(absolute), `${profile.id}/${platformKey} -> ${relativePath}`).toBe(true);
            }
        }
    });

    it("builds every accelerated profile on top of the base requirements", () => {
        for (const platformKey of PLATFORM_KEYS) {
            for (const profile of profilesForPlatform(platformKey)) {
                if (profile.id === DEFAULT_PROFILE) continue;
                const { relativePath } = resolveProfileRequirements(profile.id, platformKey);
                const contents = fs.readFileSync(path.join(repoRoot, "..", "..", "packages", "mini-backend", relativePath), "utf8");
                // Without this include a profile build would drop fastapi/uvicorn and
                // produce a sidecar that cannot start at all. The legacy profile uses
                // requirements-base-no-ort (avoids the onnxruntime CPU×GPU conflict).
                const baseInclude =
                    relativePath === "requirements-windows-nvidia-legacy.txt"
                        ? /^\s*-r\s+requirements-base-no-ort\.txt\s*$/m
                        : relativePath === "requirements-macos-apple-silicon.txt"
                            ? /^\s*-r\s+requirements\.txt\s*$/m
                            : /^\s*-r\s+requirements-common\.txt\s*$/m;
                expect(contents, `${relativePath} must include the base set`).toMatch(baseInclude);
            }
        }
    });

    it("agrees with PROFILE_REQUIREMENTS in ensure-mini-deps.py", () => {
        const fromPython = parsePythonProfileRequirements();
        const fromJs = flattenJsCatalog();

        // The CPU profile is intentionally absent from the Python map: the runtime
        // repair path treats it as "nothing to install" via
        // NO_EXTRA_DEPENDENCY_PROFILES rather than as a requirements file.
        for (const key of Array.from(fromJs.keys())) {
            if (key.startsWith(`${DEFAULT_PROFILE}|`)) fromJs.delete(key);
        }

        expect(Object.fromEntries([...fromJs].sort())).toEqual(
            Object.fromEntries([...fromPython].sort()),
        );
    });

    it("treats cpu as the default and keeps it buildable everywhere", () => {
        expect(DEFAULT_PROFILE).toBe("cpu");
        for (const platformKey of PLATFORM_KEYS) {
            expect(resolveProfileRequirements(DEFAULT_PROFILE, platformKey).relativePath).toBe(
                "requirements.txt",
            );
        }
    });

    it("rejects unknown profiles and unsupported platform combinations", () => {
        expect(() => resolveProfileRequirements("turbo", "linux")).toThrow(/Unknown hardware profile/);
        expect(() => resolveProfileRequirements("amd-rocm", "win")).toThrow(/not available on "win"/);
        expect(() => resolveProfileRequirements("apple-mps", "linux")).toThrow(/not available/);
        expect(() => resolveProfileRequirements("nvidia-cuda", "mac")).toThrow(/not available/);
    });

    it("normalizes casing and surrounding whitespace", () => {
        expect(normalizeProfile("  NVIDIA-CUDA ")).toBe("nvidia-cuda");
        expect(normalizeProfile("   ")).toBeNull();
        expect(normalizeProfile(undefined)).toBeNull();
        expect(findProfile(" Cpu ")?.id).toBe("cpu");
        expect(findProfile("nope")).toBeNull();
    });

    it("maps Node platforms onto the build platform keys", () => {
        expect(platformKeyFromNodePlatform("win32")).toBe("win");
        expect(platformKeyFromNodePlatform("darwin")).toBe("mac");
        expect(platformKeyFromNodePlatform("linux")).toBe("linux");
    });

    it("exposes unique profile ids", () => {
        expect(new Set(PROFILE_IDS).size).toBe(PROFILE_IDS.length);
    });

    it("keeps CI runtime-artifacts matrix and builder defaults as a verified publishable subset of the dev catalog", () => {
        const monorepoRoot = path.resolve(repoRoot, "..", "..");
        const workflowText = fs.readFileSync(
            path.join(monorepoRoot, ".github", "workflows", "runtime-artifacts.yml"),
            "utf8",
        );
        const builderText = fs.readFileSync(
            path.join(monorepoRoot, "scripts", "release", "build-engine-base.mjs"),
            "utf8",
        );

        const parseCiMatrix = (): Record<string, string[]> => {
            const byPlatform: Record<string, string[]> = {};
            const blockRe =
                /-\s+id:\s+[^\r\n]+\r?\n\s+os:\s+[^\r\n]+\r?\n\s+profiles:\s+"([^"]+)"\r?\n\s+manifest:\s+koma-runtime-(win32|linux|darwin)-[^\r\n]+/g;
            for (const match of workflowText.matchAll(blockRe)) {
                const profilesRaw = match[1];
                const nodePlatform = match[2];
                if (!profilesRaw || !nodePlatform) continue;
                const list = byPlatform[nodePlatform] ?? [];
                for (const profileId of profilesRaw.split(",").map((s) => s.trim()).filter(Boolean)) {
                    list.push(profileId);
                }
                byPlatform[nodePlatform] = list;
            }
            return byPlatform;
        };

        const parseBuilderDefaults = (): Record<string, string[]> => {
            const start = builderText.indexOf("PROFILES_BY_PLATFORM");
            expect(start).toBeGreaterThan(-1);
            const end = builderText.indexOf("});", start);
            const body = builderText.slice(start, end);
            const byPlatform: Record<string, string[]> = {};
            const lineRe = /(win32|linux|darwin)\s*:\s*\[([^\]]+)\]/g;
            for (const match of body.matchAll(lineRe)) {
                const nodePlatform = match[1];
                const rawList = match[2];
                if (!nodePlatform || !rawList) continue;
                const items = [...rawList.matchAll(/"([^"]+)"/g)]
                    .map((m) => m[1])
                    .filter((item): item is string => Boolean(item));
                byPlatform[nodePlatform] = items;
            }
            return byPlatform;
        };

        const ciByPlatform = parseCiMatrix();
        const builderByPlatform = parseBuilderDefaults();

        expect(Object.keys(ciByPlatform).sort()).toEqual(["darwin", "linux", "win32"]);
        expect(Object.keys(builderByPlatform).sort()).toEqual(["darwin", "linux", "win32"]);

        for (const nodePlatform of ["win32", "linux", "darwin"] as const) {
            const ciProfiles = ciByPlatform[nodePlatform] ?? [];
            const builderProfiles = builderByPlatform[nodePlatform] ?? [];
            expect(new Set(ciProfiles).size).toBe(ciProfiles.length);
            expect([...ciProfiles].sort()).toEqual([...builderProfiles].sort());

            const platformKey = platformKeyFromNodePlatform(nodePlatform);
            if (platformKey !== "win" && platformKey !== "mac" && platformKey !== "linux") {
                throw new Error(`Unexpected platform key "${platformKey}" for "${nodePlatform}"`);
            }
            const devCatalogIds = new Set(profilesForPlatform(platformKey).map((p) => p.id));
            for (const publishedId of builderProfiles) {
                expect(
                    devCatalogIds.has(publishedId),
                    `Published profile "${publishedId}" on "${nodePlatform}" must exist in dev catalog`,
                ).toBe(true);
                const resolved = resolveProfileRequirements(publishedId, platformKey);
                const reqPath = path.join(monorepoRoot, "packages", "mini-backend", resolved.relativePath);
                expect(fs.existsSync(reqPath), `${publishedId}/${nodePlatform} -> ${resolved.relativePath}`).toBe(true);
            }
        }

        // Dev-only profiles must not leak into published builder/CI defaults
        expect(builderByPlatform.linux).not.toContain("amd-rocm");
        expect(builderByPlatform.linux).not.toContain("nvidia-cuda-legacy");
        expect(builderByPlatform.linux).not.toContain("nvidia-tensorrt");
        expect(builderByPlatform.win32).not.toContain("nvidia-tensorrt");
    });
});
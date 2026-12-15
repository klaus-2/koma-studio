import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
    PIP_DOWNLOAD_ARGS,
    PIP_INSTALL_MAX_ATTEMPTS,
    TORCH_CUDA_INDEX_URL,
    TORCH_CUDA_LEGACY_INDEX_URL,
    TORCH_CUDA_LEGACY_SPECS,
    TORCH_CUDA_SPECS,
    conflictingOnnxruntimeVariant,
    isPackageInstalled,
    onnxruntimeVariantOf,
    requiresNvidiaProviderProbe,
    resolveOnnxruntimeRequirement,
    runWithRetries,
    torchCudaProbeSnippetForProfile,
    torchCudaVersionMatchesProfile,
    torchIndexUrlForProfile,
    torchInstallSpecsForProfile,
    withoutTorchLines,
    type SpawnSyncLike,
} from "../../scripts/lib/mini-venv-gpu.mjs";

const tauriRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("requiresNvidiaProviderProbe", () => {
    it("asserts the CUDA provider for every NVIDIA profile", () => {
        expect(requiresNvidiaProviderProbe("nvidia-cuda")).toBe(true);
        expect(requiresNvidiaProviderProbe("nvidia-cuda-legacy")).toBe(true);
        expect(requiresNvidiaProviderProbe("nvidia-tensorrt")).toBe(true);
    });

    it("leaves non-NVIDIA profiles alone", () => {
        expect(requiresNvidiaProviderProbe("cpu")).toBe(false);
        expect(requiresNvidiaProviderProbe("amd-rocm")).toBe(false);
        expect(requiresNvidiaProviderProbe("apple-mps")).toBe(false);
        expect(requiresNvidiaProviderProbe("")).toBe(false);
        expect(requiresNvidiaProviderProbe(undefined)).toBe(false);
    });
});

describe("resolveOnnxruntimeRequirement", () => {
    it("finds the pinned GPU wheel among the requirement lines", () => {
        const lines = [
            "fastapi==0.115.0",
            "onnxruntime-gpu==1.18.1",
            "nvidia-cudnn-cu11==8.9.5.29",
        ];
        expect(resolveOnnxruntimeRequirement(lines)).toBe("onnxruntime-gpu==1.18.1");
    });

    it("finds the pinned CPU wheel", () => {
        const lines = ["onnxruntime==1.22.1", "torch>=2.5.0"];
        expect(resolveOnnxruntimeRequirement(lines)).toBe("onnxruntime==1.22.1");
    });

    it("lets the profile file's own pin beat the base set's CPU pin", () => {
        // Expansion order for a modern profile: `-r requirements.txt` (CPU
        // onnxruntime) first, then the profile's own onnxruntime-gpu line.
        const lines = [
            "fastapi==0.115.0",
            "onnxruntime==1.22.1",
            "onnxruntime-gpu==1.22.0",
            "nvidia-cuda-runtime-cu12",
        ];
        expect(resolveOnnxruntimeRequirement(lines)).toBe("onnxruntime-gpu==1.22.0");
    });

    it("returns null when no ONNX runtime is pinned", () => {
        expect(resolveOnnxruntimeRequirement(["torch>=2.5.0"])).toBeNull();
        expect(resolveOnnxruntimeRequirement([])).toBeNull();
    });
});

describe("onnxruntimeVariantOf", () => {
    it("reads the variant out of a pinned requirement", () => {
        expect(onnxruntimeVariantOf("onnxruntime-gpu==1.18.1")).toBe("onnxruntime-gpu");
        expect(onnxruntimeVariantOf("onnxruntime==1.22.1")).toBe("onnxruntime");
    });

    it("rejects requirements that are not ONNX Runtime", () => {
        expect(onnxruntimeVariantOf("onnxruntime-something==1.0.0")).toBeNull();
        expect(onnxruntimeVariantOf("onnxruntime-openvino==1.22.0")).toBeNull();
        expect(onnxruntimeVariantOf(null)).toBeNull();
    });
});

describe("conflictingOnnxruntimeVariant", () => {
    it("names the CPU package as the conflict of a GPU profile", () => {
        expect(conflictingOnnxruntimeVariant("onnxruntime-gpu")).toBe("onnxruntime");
    });

    it("names the GPU package as the conflict of a CPU profile", () => {
        expect(conflictingOnnxruntimeVariant("onnxruntime")).toBe("onnxruntime-gpu");
    });

    it("returns null for an unknown variant", () => {
        expect(conflictingOnnxruntimeVariant("onnxruntime-openvino")).toBeNull();
    });
});

describe("withoutTorchLines", () => {
    it("drops torch and torchvision but keeps everything else", () => {
        const lines = [
            "torch>=2.5.0",
            "torchvision>=0.20.0",
            "transformers>=4.50.0",
            "psutil>=5.9.0",
        ];
        expect(withoutTorchLines(lines)).toEqual(["transformers>=4.50.0", "psutil>=5.9.0"]);
    });

    it("does not drop packages whose name merely starts with torch", () => {
        expect(withoutTorchLines(["torchao==0.1.0"])).toEqual(["torchao==0.1.0"]);
    });
});

describe("TORCH_CUDA_INDEX_URL", () => {
    it("points the modern profiles at the CUDA 13 wheel index", () => {
        expect(TORCH_CUDA_INDEX_URL).toBe("https://download.pytorch.org/whl/cu130");
    });

    it("matches the backend provisioner's index (single source of truth)", () => {
        const source = fs.readFileSync(
            path.join(tauriRoot, "..", "..", "packages", "mini-backend", "mini_backend_tools", "torch_wheels.py"),
            "utf8",
        );
        const match = source.match(/TORCH_CUDA_INDEX_URL = "([^"]+)"/);
        expect(match?.[1]).toBe(TORCH_CUDA_INDEX_URL);
    });
});

/** The constant named *name* as the Python provisioner declares it. */
const pythonConstant = (source: string, name: string): string | undefined =>
    source.match(new RegExp(`${name} = "([^"]+)"`))?.[1];

describe("torch wheel policy parity", () => {
    const source = fs.readFileSync(
        path.join(tauriRoot, "..", "..", "packages", "mini-backend", "mini_backend_tools", "torch_wheels.py"),
        "utf8",
    );

    it("keeps the legacy index on the cu118 build line the provisioner names", () => {
        expect(TORCH_CUDA_LEGACY_INDEX_URL).toBe("https://download.pytorch.org/whl/cu118");
        expect(pythonConstant(source, "TORCH_CUDA_LEGACY_INDEX_URL")).toBe(TORCH_CUDA_LEGACY_INDEX_URL);
    });

    it("pins the modern specs to the provisioner's exact CUDA 13 wheels", () => {
        expect([...TORCH_CUDA_SPECS]).toEqual(["torch==2.14.1", "torchvision==0.29.1"]);
        const declared = source.match(/TORCH_CUDA_SPECS[^=]*=\s*\(([^)]*)\)/)?.[1] ?? "";
        const specs = [...declared.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
        expect(specs).toEqual([...TORCH_CUDA_SPECS]);
    });

    it("leaves the legacy specs unpinned, matching the provisioner's legacy return", () => {
        expect([...TORCH_CUDA_LEGACY_SPECS]).toEqual(["torch", "torchvision"]);
    });
});

describe("torchIndexUrlForProfile", () => {
    it("serves the legacy profile from cu118 and the modern profiles from cu130", () => {
        expect(torchIndexUrlForProfile("nvidia-cuda-legacy")).toBe(TORCH_CUDA_LEGACY_INDEX_URL);
        expect(torchIndexUrlForProfile("nvidia-cuda")).toBe(TORCH_CUDA_INDEX_URL);
        expect(torchIndexUrlForProfile("nvidia-tensorrt")).toBe(TORCH_CUDA_INDEX_URL);
    });

    it("overrides nothing for profiles that install torch from PyPI", () => {
        expect(torchIndexUrlForProfile("cpu")).toBeNull();
        expect(torchIndexUrlForProfile("windows-directml")).toBeNull();
        expect(torchIndexUrlForProfile(undefined)).toBeNull();
    });
});

describe("torchInstallSpecsForProfile", () => {
    it("pins the modern profiles and leaves the legacy profile unpinned", () => {
        expect([...torchInstallSpecsForProfile("nvidia-cuda-legacy")]).toEqual([
            "torch",
            "torchvision",
        ]);
        expect([...torchInstallSpecsForProfile("nvidia-cuda")]).toEqual([
            "torch==2.14.1",
            "torchvision==0.29.1",
        ]);
        expect([...torchInstallSpecsForProfile("nvidia-tensorrt")]).toEqual([
            ...TORCH_CUDA_SPECS,
        ]);
    });

    it("falls back to the unpinned specs for every other profile", () => {
        expect([...torchInstallSpecsForProfile("cpu")]).toEqual(["torch", "torchvision"]);
        expect([...torchInstallSpecsForProfile(undefined)]).toEqual([...TORCH_CUDA_LEGACY_SPECS]);
    });
});

describe("torchCudaVersionMatchesProfile", () => {
    it("accepts only the CUDA major the profile installs", () => {
        expect(torchCudaVersionMatchesProfile("nvidia-cuda-legacy", "11.8")).toBe(true);
        expect(torchCudaVersionMatchesProfile("nvidia-cuda-legacy", "13.0")).toBe(false);
        expect(torchCudaVersionMatchesProfile("nvidia-cuda", "13.0")).toBe(true);
        expect(torchCudaVersionMatchesProfile("nvidia-tensorrt", "13.0")).toBe(true);
        expect(torchCudaVersionMatchesProfile("nvidia-cuda", "11.8")).toBe(false);
    });

    it("rejects a missing or CPU-only torch instead of trusting it", () => {
        expect(torchCudaVersionMatchesProfile("nvidia-cuda-legacy", "")).toBe(false);
        expect(torchCudaVersionMatchesProfile("nvidia-cuda-legacy", null)).toBe(false);
        expect(torchCudaVersionMatchesProfile("cpu", "11.8")).toBe(false);
    });
});

describe("torchCudaProbeSnippetForProfile", () => {
    it("asserts the CUDA major the profile's wheel must report", () => {
        expect(torchCudaProbeSnippetForProfile("nvidia-cuda-legacy")).toContain('startswith("11.")');
        expect(torchCudaProbeSnippetForProfile("nvidia-cuda")).toContain('startswith("13.")');
        expect(torchCudaProbeSnippetForProfile("nvidia-tensorrt")).toContain("torch.version.cuda");
    });

    it("adds nothing for profiles without a CUDA torch requirement", () => {
        expect(torchCudaProbeSnippetForProfile("cpu")).toBe("");
        expect(torchCudaProbeSnippetForProfile(undefined)).toBe("");
    });
});

describe("runWithRetries", () => {
    it("returns the first attempt's value without sleeping", () => {
        const sleeps: number[] = [];
        const result = runWithRetries({
            sleep: (delayMs) => sleeps.push(delayMs),
            fn: () => "installed",
        });
        expect(result).toBe("installed");
        expect(sleeps).toEqual([]);
    });

    it("recovers from one transient failure and reports the backoff", () => {
        const sleeps: number[] = [];
        const retries: number[] = [];
        let calls = 0;
        const result = runWithRetries({
            baseDelayMs: 5000,
            sleep: (delayMs) => sleeps.push(delayMs),
            onRetry: ({ attempt, delayMs }) => retries.push(attempt, delayMs),
            fn: () => {
                calls += 1;
                if (calls === 1) throw new Error("ReadTimeoutError");
                return "installed";
            },
        });
        expect(result).toBe("installed");
        expect(calls).toBe(2);
        expect(sleeps).toEqual([5000]);
        expect(retries).toEqual([1, 5000]);
    });

    it("rethrows the last error once the attempts run out", () => {
        const sleeps: number[] = [];
        let calls = 0;
        expect(() =>
            runWithRetries({
                maxAttempts: PIP_INSTALL_MAX_ATTEMPTS,
                baseDelayMs: 5000,
                sleep: (delayMs) => sleeps.push(delayMs),
                fn: () => {
                    calls += 1;
                    throw new Error(`attempt ${calls} failed`);
                },
            }),
        ).toThrow("attempt 3 failed");
        expect(calls).toBe(PIP_INSTALL_MAX_ATTEMPTS);
        // Linear backoff capped at 20s, matching the backend provisioner.
        expect(sleeps).toEqual([5000, 10000]);
    });

    it("refuses to run zero attempts", () => {
        expect(() => runWithRetries({ maxAttempts: 0, sleep: () => undefined, fn: () => "x" })).toThrow(
            /at least one attempt/,
        );
    });
});

describe("mini-venv.mjs wiring", () => {
    const source = fs.readFileSync(path.join(tauriRoot, "scripts", "mini-venv.mjs"), "utf8");

    it("resolves the torch index from the active profile instead of one hardcoded URL", () => {
        expect(source).not.toMatch(/TORCH_CUDA_INDEX_URL/);
        expect(source).toContain("torchIndexUrlForProfile(activeProfile)");
        expect(source).toContain("torchInstallSpecsForProfile(activeProfile)");
        expect(source).toContain("torchCudaVersionMatchesProfile(activeProfile, torchCuda)");
    });

    it("gives every remote pip install the download budget and retries the heavy steps", () => {
        const installs = source.match(/"-m",\s*"pip",\s*"install"/g) ?? [];
        const flagged = source.match(/\.\.\.PIP_DOWNLOAD_ARGS/g) ?? [];
        expect(installs.length).toBeGreaterThan(0);
        expect(flagged).toHaveLength(installs.length);
        expect([...PIP_DOWNLOAD_ARGS]).toEqual(["--timeout", "120", "--retries", "10"]);
        expect(source).toContain("runPipWithRetries(");
    });

    it("probes the sidecar's own first imports, psutil and uvicorn included", () => {
        const declared = source.match(/const QUERY_MODULES = \[([^\]]*)\]/)?.[1] ?? "";
        const modules = [...declared.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
        expect(modules).toEqual(["psutil", "uvicorn", "fastapi", "onnxruntime", "torch", "cv2"]);
    });
});

describe("isPackageInstalled", () => {
    const fakeSpawn = (status: number | null, error?: Error) => {
        const calls: Array<{ args: readonly string[] }> = [];
        const spawn: SpawnSyncLike = (_command, args) => {
            calls.push({ args });
            return { status, error };
        };
        return Object.assign(spawn, { calls });
    };

    it("reports a package whose dist-info resolves as installed", () => {
        const spawn = fakeSpawn(0);
        expect(isPackageInstalled({ pythonPath: "py", name: "onnxruntime", spawnSync: spawn })).toBe(true);
    });

    it("reports an absent package as not installed (exit 1)", () => {
        const spawn = fakeSpawn(1);
        expect(
            isPackageInstalled({ pythonPath: "py", name: "onnxruntime-gpu", spawnSync: spawn }),
        ).toBe(false);
    });

    it("treats a spawn failure (timeout, ENOENT) as not installed", () => {
        const spawn = fakeSpawn(null, new Error("ETIMEDOUT"));
        expect(
            isPackageInstalled({ pythonPath: "py", name: "onnxruntime", spawnSync: spawn }),
        ).toBe(false);
    });

    it("passes the package name as argv, not interpolated into the script", () => {
        const spawn = fakeSpawn(0);
        isPackageInstalled({ pythonPath: "py", name: "onnxruntime-gpu", spawnSync: spawn });

        const call = spawn.calls[0];
        if (!call) throw new Error("expected the probe spawn to run");
        const script = call.args[1] ?? "";
        expect(script).toContain("metadata.version(sys.argv[1])");
        expect(script).not.toContain("onnxruntime");
        expect(call.args[2]).toBe("onnxruntime-gpu");
    });
});

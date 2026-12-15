import type { SpawnSyncOptions } from "node:child_process";

export interface SpawnSyncLikeResult {
    error?: Error;
    status?: number | null;
}

export type SpawnSyncLike = (
    command: string,
    args: readonly string[],
    options?: SpawnSyncOptions,
) => SpawnSyncLikeResult;

export interface IsPackageInstalledInput {
    pythonPath: string;
    name: string;
    spawnSync: SpawnSyncLike;
}

export declare const CUDA_PROVIDER_PROBE_SNIPPET: string;
export declare const TORCH_CUDA_INDEX_URL: string;
export declare const TORCH_CUDA_LEGACY_INDEX_URL: string;
export declare const TORCH_CUDA_SPECS: readonly string[];
export declare const TORCH_CUDA_LEGACY_SPECS: readonly string[];

/** pip flags (`--timeout 120 --retries 10`) every remote install must carry. */
export declare const PIP_DOWNLOAD_ARGS: readonly string[];

/** Outer attempts around one pip invocation. */
export declare const PIP_INSTALL_MAX_ATTEMPTS: number;

export interface PipRetryInfo {
    /** The attempt that just failed, counting from 1. */
    attempt: number;
    /** Milliseconds waited before the next attempt. */
    delayMs: number;
    /** The error the failed attempt threw. */
    error: unknown;
}

export interface RunWithRetriesInput<T> {
    /** Attempts before the last error is rethrown. Defaults to {@link PIP_INSTALL_MAX_ATTEMPTS}. */
    maxAttempts?: number;
    /** First backoff step in milliseconds; grows linearly and caps at 20 seconds. */
    baseDelayMs?: number;
    /** Synchronous wait used between attempts. */
    sleep: (delayMs: number) => void;
    /** Called after a failed attempt that will be retried. */
    onRetry?: (info: PipRetryInfo) => void;
    /** The operation to attempt. */
    fn: () => T;
}

export declare function torchIndexUrlForProfile(
    profile: string | null | undefined,
): string | null;

export declare function torchInstallSpecsForProfile(
    profile: string | null | undefined,
): readonly string[];

export declare function torchCudaVersionMatchesProfile(
    profile: string | null | undefined,
    torchCuda: unknown,
): boolean;

export declare function torchCudaProbeSnippetForProfile(
    profile: string | null | undefined,
): string;

export declare function runWithRetries<T>(input: RunWithRetriesInput<T>): T;

export declare function requiresNvidiaProviderProbe(
    profile: string | null | undefined,
): boolean;

export declare function resolveOnnxruntimeRequirement(
    lines: readonly string[],
): string | null;

export declare function onnxruntimeVariantOf(
    requirement: string | null | undefined,
): string | null;

export declare function conflictingOnnxruntimeVariant(
    variant: string | null | undefined,
): string | null;

export declare function withoutTorchLines(lines: readonly string[]): string[];

export declare function isPackageInstalled(input: IsPackageInstalledInput): boolean;

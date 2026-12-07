import type { AioDeviceInfo } from '@/models/aioStageCatalog.types';
import type { DesktopMiniBackendRuntimeState } from '@/types';

import {
  CPU_ONLY_DEVICE_KEY,
  CPU_ONLY_DISPLAY_NAME,
  cleanGPUName,
  deviceKeyDisplayName,
  getDeviceOverrides,
  getSanitizedGpuFallback,
  isAppleSiliconCheck,
  isSanitizedRenderer,
  matchApple,
  matchAppleKey,
  matchGPU,
  matchJetsonAGXOrin,
  parseVRAMFromName,
  APPLE_DB,
} from './gpu-db';
import type { HardwareInfo, HardwareOverrides } from './types';

const DEFAULT_SYSTEM_BANDWIDTH_GBS = 50;
const COMMON_VRAM_SIZES: readonly number[] = [
  1, 2, 3, 4, 6, 8, 10, 11, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96, 128, 192,
];

export function emptyHardware(): HardwareInfo {
  return {
    source: 'unknown',
    gpuRenderer: null,
    gpuVendor: null,
    gpuSanitized: false,
    gpuEstimated: false,
    gpuCores: null,
    ramGB: null,
    estimatedVRAM: null,
    memoryBandwidth: null,
    systemRAM: null,
    deviceMemoryRaw: null,
    webgpu: false,
    webgpuDevice: null,
    webgpuArch: null,
    isAppleSilicon: false,
    isUnifiedMemory: false,
    isSbc: false,
    gpuCount: 1,
    totalUsableRAM: null,
    platform: null,
    deviceName: null,
  };
}

export function snapVramGb(vramGb: number): number {
  for (const size of COMMON_VRAM_SIZES) {
    if (Math.abs(size - vramGb) / size <= 0.07) return size;
  }
  return Math.round(vramGb * 10) / 10;
}

export function estimateBandwidthHeuristic(
  renderer: string | null,
  vendor: string | null,
  vramGb: number | null,
): number | null {
  if (!renderer && !vendor) return null;
  const upper = (renderer ?? '').toUpperCase();
  const v = (vendor ?? '').toUpperCase();
  const isNvidia = v.includes('NVIDIA') || upper.includes('NVIDIA') || upper.includes('GEFORCE');
  const isAmd = v.includes('AMD') || v.includes('ATI') || upper.includes('RADEON');
  const isIntel = v.includes('INTEL') || upper.includes('INTEL');
  const vram = vramGb ?? 0;

  if (isIntel && (upper.includes('UHD') || upper.includes('IRIS') || upper.includes('HD GRAPHICS'))) {
    return 50;
  }
  if (isNvidia) {
    if (upper.includes('RTX')) {
      if (vram >= 20) return 700;
      if (vram >= 12) return 450;
      if (vram >= 8) return 300;
      return 250;
    }
    if (upper.includes('GTX')) {
      if (vram >= 8) return 250;
      if (vram >= 4) return 150;
      return 112;
    }
    return vram >= 8 ? 300 : 150;
  }
  if (isAmd) {
    if (upper.includes('RADEON GRAPHICS')) return 55;
    if (vram >= 16) return 500;
    if (vram >= 8) return 300;
    if (vram >= 4) return 180;
    return 150;
  }
  return null;
}

function estimateAppleBandwidthFromRam(unifiedRamGb: number): number {
  if (unifiedRamGb <= 16) return 100;
  if (unifiedRamGb <= 24) return 150;
  if (unifiedRamGb <= 36) return 273;
  if (unifiedRamGb <= 64) return 400;
  if (unifiedRamGb <= 128) return 546;
  return 800;
}

interface WebGpuAdapterLike {
  info?: { device?: string; architecture?: string };
  limits?: { maxBufferSize?: number };
}

interface WebGpuLike {
  requestAdapter(options?: {
    powerPreference?: 'high-performance' | 'low-power';
  }): Promise<WebGpuAdapterLike | null>;
}

const isWebGpuLike = (value: unknown): value is WebGpuLike =>
  typeof value === 'object' &&
  value !== null &&
  typeof Reflect.get(value, 'requestAdapter') === 'function';

function readNavigatorNumber(key: string): number | null {
  if (typeof navigator === 'undefined') return null;
  const raw: unknown = Reflect.get(navigator, key);
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null;
}

interface WebGlInfo {
  renderer: string | null;
  vendor: string | null;
}

function readWebGlInfo(): WebGlInfo {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
    if (!gl) return { renderer: null, vendor: null };
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const rendererRaw: unknown = ext
      ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER);
    const vendorRaw: unknown = ext
      ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)
      : gl.getParameter(gl.VENDOR);
    return {
      renderer: typeof rendererRaw === 'string' ? rendererRaw : null,
      vendor: typeof vendorRaw === 'string' ? vendorRaw : null,
    };
  } catch {
    return { renderer: null, vendor: null };
  }
}

function estimateVramFromWebGpu(adapter: WebGpuAdapterLike): number | null {
  const maxBuffer = adapter.limits?.maxBufferSize;
  if (!maxBuffer) return null;
  const maxBufferGB = maxBuffer / 1024 ** 3;
  if (maxBufferGB < 0.5) return null;
  const rawEstimate = maxBufferGB * 2;
  let closest = COMMON_VRAM_SIZES[0] ?? 2;
  for (const size of COMMON_VRAM_SIZES) {
    if (Math.abs(size - rawEstimate) < Math.abs(closest - rawEstimate)) closest = size;
  }
  return closest >= 2 ? closest : null;
}

function detectPlatform(): string | null {
  if (typeof navigator === 'undefined') return null;
  const ua = navigator.userAgent;
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'macOS';
  if (/Linux/i.test(ua)) return 'Linux';
  return null;
}

export async function detectBrowserHardware(): Promise<HardwareInfo> {
  const hw = emptyHardware();
  if (typeof navigator === 'undefined' || typeof document === 'undefined') return hw;
  if (/jsdom/i.test(navigator.userAgent)) return hw;

  const gl = readWebGlInfo();
  const sanitized = isSanitizedRenderer(gl.renderer);
  const renderer = sanitized ? null : gl.renderer;
  const deviceMemory = readNavigatorNumber('deviceMemory');
  hw.platform = detectPlatform();
  hw.gpuVendor = gl.vendor;
  hw.gpuSanitized = sanitized;
  hw.deviceMemoryRaw = deviceMemory;

  let adapter: WebGpuAdapterLike | null = null;
  try {
    const gpu: unknown = Reflect.get(navigator, 'gpu');
    if (isWebGpuLike(gpu)) {
      adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
    }
  } catch {
    adapter = null;
  }
  const webgpuDevice = adapter?.info?.device || null;
  hw.webgpu = adapter !== null;
  hw.webgpuDevice = webgpuDevice;
  hw.webgpuArch = adapter?.info?.architecture ?? null;

  const identity = renderer ?? webgpuDevice ?? '';
  const jetson = matchJetsonAGXOrin(identity);
  const appleKey = identity ? matchAppleKey(identity) : null;
  const isApple = identity ? isAppleSiliconCheck(identity) || appleKey !== null : false;
  const gpuMatch = identity ? matchGPU(identity) : null;

  hw.gpuRenderer = renderer ?? webgpuDevice;

  if (jetson) {
    hw.source = 'browser';
    hw.deviceName = jetson.name;
    hw.totalUsableRAM = jetson.ram;
    hw.ramGB = jetson.ram;
    hw.memoryBandwidth = jetson.bw;
    hw.gpuCores = jetson.gpuCores;
    hw.isUnifiedMemory = true;
    hw.isSbc = true;
    return hw;
  }

  if (isApple) {
    const apple = matchApple(identity);
    const specific = appleKey !== null;
    hw.source = 'browser';
    hw.isAppleSilicon = true;
    hw.deviceName = specific && appleKey ? `Apple ${appleKey.replace(/\b\w/g, (c) => c.toUpperCase())}` : null;
    if (specific && apple) {
      hw.totalUsableRAM = apple.ram;
      hw.ramGB = apple.ram;
      hw.memoryBandwidth = apple.bw;
      hw.gpuCores = apple.gpuCores;
    } else {
      hw.gpuEstimated = true;
    }
    return hw;
  }

  if (gpuMatch && gpuMatch.vram === 0 && parseVRAMFromName(identity) === null) {
    hw.source = 'browser';
    hw.isUnifiedMemory = true;
    hw.memoryBandwidth = gpuMatch.bw;
    hw.gpuCores = gpuMatch.cores;
    const shared = deviceMemory === null ? 16 : deviceMemory >= 8 ? 16 : deviceMemory;
    hw.totalUsableRAM = shared;
    hw.ramGB = shared;
    hw.deviceName = cleanGPUName(identity);
    return hw;
  }

  if (gpuMatch) {
    const vram = parseVRAMFromName(identity) ?? gpuMatch.vram;
    hw.source = 'browser';
    hw.estimatedVRAM = vram;
    hw.totalUsableRAM = vram;
    hw.ramGB = vram;
    hw.memoryBandwidth = gpuMatch.bw;
    hw.gpuCores = gpuMatch.cores;
    hw.systemRAM = deviceMemory === null ? null : deviceMemory >= 8 ? 16 : 4;
    hw.deviceName = cleanGPUName(identity);
    return hw;
  }

  if (sanitized) {
    const fallback = getSanitizedGpuFallback(gl.renderer, gl.vendor);
    if (fallback) {
      hw.source = 'browser';
      hw.isUnifiedMemory = fallback.unified;
      hw.totalUsableRAM = fallback.ramGB;
      hw.ramGB = fallback.ramGB;
      hw.memoryBandwidth = fallback.bandwidth;
      hw.gpuEstimated = true;
    }
    return hw;
  }

  const webgpuVram = adapter ? estimateVramFromWebGpu(adapter) : null;
  const namedVram = identity ? parseVRAMFromName(identity) : null;
  const vram = namedVram ?? webgpuVram;
  if (vram !== null) {
    hw.source = 'browser';
    hw.estimatedVRAM = vram;
    hw.totalUsableRAM = vram;
    hw.ramGB = vram;
    hw.memoryBandwidth = estimateBandwidthHeuristic(renderer, gl.vendor, vram);
    hw.gpuEstimated = true;
    hw.deviceName = identity ? cleanGPUName(identity) : null;
  }
  return hw;
}

type RuntimeGpuSnapshot = Pick<DesktopMiniBackendRuntimeState, 'gpuName' | 'vramGb'>;

export interface HardwareSources {
  deviceInfo: AioDeviceInfo | null;
  runtimeState: RuntimeGpuSnapshot | null;
  browserHw: HardwareInfo | null;
}

const hasMemory = (hw: HardwareInfo | null): hw is HardwareInfo =>
  hw !== null && hw.source !== 'unknown' && hw.totalUsableRAM !== null;

function positive(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function resolveFromBackend(
  name: string,
  profile: string | null | undefined,
  vramRaw: number | null,
  systemRam: number | null,
  browserHw: HardwareInfo | null,
): HardwareInfo | null {
  const hw = emptyHardware();
  hw.source = 'backend';
  hw.gpuRenderer = name;
  hw.deviceName = name;
  hw.platform = browserHw?.platform ?? null;

  const jetson = matchJetsonAGXOrin(name);
  if (jetson) {
    const ram = systemRam ?? jetson.ram;
    hw.deviceName = jetson.name;
    hw.isUnifiedMemory = true;
    hw.isSbc = true;
    hw.totalUsableRAM = ram;
    hw.ramGB = ram;
    hw.memoryBandwidth = jetson.bw;
    hw.gpuCores = jetson.gpuCores;
    return ram === null ? null : hw;
  }

  const appleKey = matchAppleKey(name) ?? matchAppleKey(browserHw?.gpuRenderer ?? '');
  const isApple = profile === 'apple-mps' || isAppleSiliconCheck(name) || matchAppleKey(name) !== null;
  if (isApple) {
    const apple = appleKey ? APPLE_DB[appleKey] : undefined;
    const ram = systemRam ?? vramRaw ?? apple?.ram ?? null;
    if (ram === null) return null;
    hw.isAppleSilicon = true;
    hw.totalUsableRAM = ram;
    hw.ramGB = ram;
    hw.memoryBandwidth = apple?.bw ?? estimateAppleBandwidthFromRam(ram);
    hw.gpuCores = apple?.gpuCores ?? null;
    hw.gpuEstimated = apple === undefined;
    if (appleKey) hw.deviceName = deviceKeyDisplayName(`apple:${appleKey}`);
    return hw;
  }

  const gpuMatch = matchGPU(name);
  if (gpuMatch && gpuMatch.vram === 0 && vramRaw === null) {
    const ram = systemRam ?? 16;
    hw.isUnifiedMemory = true;
    hw.totalUsableRAM = ram;
    hw.ramGB = ram;
    hw.memoryBandwidth = gpuMatch.bw;
    hw.gpuCores = gpuMatch.cores;
    return hw;
  }

  const vram = vramRaw !== null ? snapVramGb(vramRaw) : (parseVRAMFromName(name) ?? positive(gpuMatch?.vram));
  if (vram === null) return null;
  hw.estimatedVRAM = vram;
  hw.totalUsableRAM = vram;
  hw.ramGB = vram;
  hw.systemRAM = systemRam;
  hw.memoryBandwidth = gpuMatch?.bw ?? estimateBandwidthHeuristic(name, null, vram);
  hw.gpuCores = gpuMatch?.cores ?? null;
  hw.gpuEstimated = gpuMatch === null;
  return hw;
}

export function resolveHardwareFromSources(sources: HardwareSources): HardwareInfo {
  const { deviceInfo, runtimeState, browserHw } = sources;
  const systemRam = positive(deviceInfo?.system_ram_gb);
  const ramBandwidthGbs = positive(deviceInfo?.ram_bandwidth_gbs);
  const gpuName = deviceInfo?.has_gpu ? deviceInfo.name : (runtimeState?.gpuName ?? null);
  const hasGpu = deviceInfo ? deviceInfo.has_gpu : gpuName !== null;
  const vramRaw = positive(deviceInfo?.vram_gb) ?? positive(runtimeState?.vramGb);

  if (hasGpu && (gpuName !== null || vramRaw !== null)) {
    const resolved = resolveFromBackend(
      gpuName ?? 'GPU',
      deviceInfo?.profile ?? null,
      vramRaw,
      systemRam,
      browserHw,
    );
    if (resolved) {
      if (ramBandwidthGbs !== null) resolved.ramBandwidthGbs = ramBandwidthGbs;
      return resolved;
    }
    if (hasMemory(browserHw)) return { ...browserHw, source: 'browser' };
    const unknown = emptyHardware();
    unknown.deviceName = gpuName;
    return unknown;
  }

  if (deviceInfo && !hasGpu && systemRam !== null) {
    const hw = emptyHardware();
    hw.source = 'backend';
    hw.deviceName = deviceInfo.name || 'CPU';
    hw.totalUsableRAM = systemRam;
    hw.ramGB = systemRam;
    hw.systemRAM = systemRam;
    hw.ramBandwidthGbs = ramBandwidthGbs;
    hw.memoryBandwidth = ramBandwidthGbs ?? DEFAULT_SYSTEM_BANDWIDTH_GBS;
    hw.platform = browserHw?.platform ?? null;
    return hw;
  }

  if (hasMemory(browserHw)) return { ...browserHw, source: 'browser' };
  return emptyHardware();
}

export function hasActiveOverrides(overrides: HardwareOverrides): boolean {
  return Object.values(overrides).some((value) => value !== undefined);
}

export function applyHardwareOverrides(
  base: HardwareInfo,
  overrides: HardwareOverrides,
): HardwareInfo {
  if (!hasActiveOverrides(overrides)) return base;
  const result: HardwareInfo = { ...base, source: 'manual' };

  if (overrides.device && (overrides.device === CPU_ONLY_DEVICE_KEY || getDeviceOverrides(overrides.device))) {
    result.deviceName =
      overrides.device === CPU_ONLY_DEVICE_KEY
        ? CPU_ONLY_DISPLAY_NAME
        : deviceKeyDisplayName(overrides.device);
    result.gpuSanitized = false;
    result.gpuEstimated = false;
  }
  if (overrides.isAppleSilicon !== undefined) result.isAppleSilicon = overrides.isAppleSilicon;
  if (overrides.isUnifiedMemory !== undefined) result.isUnifiedMemory = overrides.isUnifiedMemory;
  if (overrides.isSbc !== undefined) result.isSbc = overrides.isSbc;
  result.gpuCount = overrides.gpuCount ?? 1;
  if (overrides.estimatedVRAM !== undefined) result.estimatedVRAM = overrides.estimatedVRAM;
  if (overrides.ramGB !== undefined) {
    result.ramGB = overrides.ramGB;
    result.totalUsableRAM = overrides.ramGB;
  }
  if (overrides.systemRAM !== undefined) result.systemRAM = overrides.systemRAM;
  if (result.isAppleSilicon || result.isUnifiedMemory) result.systemRAM = null;
  if (overrides.memoryBandwidth !== undefined) result.memoryBandwidth = overrides.memoryBandwidth;
  if (overrides.gpuCores !== undefined) result.gpuCores = overrides.gpuCores;
  return result;
}

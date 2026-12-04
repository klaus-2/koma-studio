import { create } from 'zustand';

import {
  detectBrowserHardware,
  getDeviceOverrides,
  hasActiveOverrides,
  type HardwareInfo,
  type HardwareOverrides,
} from '@/models/hardware-compatibility';

export const HARDWARE_OVERRIDES_STORAGE_KEY = 'koma-hardware-overrides-v1';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readPositiveNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

const readBoolean = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined;

function sanitizeOverrides(raw: unknown): HardwareOverrides {
  if (!isRecord(raw)) return {};
  const clean: HardwareOverrides = {};
  if (typeof raw.device === 'string' && raw.device.trim().length > 0) {
    clean.device = raw.device.trim();
  }
  const ramGB = readPositiveNumber(raw.ramGB);
  if (ramGB !== undefined) clean.ramGB = ramGB;
  const systemRAM = readPositiveNumber(raw.systemRAM);
  if (systemRAM !== undefined) clean.systemRAM = systemRAM;
  const memoryBandwidth = readPositiveNumber(raw.memoryBandwidth);
  if (memoryBandwidth !== undefined) clean.memoryBandwidth = memoryBandwidth;
  const gpuCores = readPositiveNumber(raw.gpuCores);
  if (gpuCores !== undefined) clean.gpuCores = gpuCores;
  const isAppleSilicon = readBoolean(raw.isAppleSilicon);
  if (isAppleSilicon !== undefined) clean.isAppleSilicon = isAppleSilicon;
  const isUnifiedMemory = readBoolean(raw.isUnifiedMemory);
  if (isUnifiedMemory !== undefined) clean.isUnifiedMemory = isUnifiedMemory;
  const isSbc = readBoolean(raw.isSbc);
  if (isSbc !== undefined) clean.isSbc = isSbc;
  const gpuCount = readPositiveNumber(raw.gpuCount);
  if (gpuCount !== undefined && gpuCount > 1) clean.gpuCount = Math.min(8, Math.round(gpuCount));
  if (raw.estimatedVRAM === null) {
    clean.estimatedVRAM = null;
  } else {
    const estimatedVRAM = readPositiveNumber(raw.estimatedVRAM);
    if (estimatedVRAM !== undefined) clean.estimatedVRAM = estimatedVRAM;
  }
  return clean;
}

export function loadStoredHardwareOverrides(): HardwareOverrides {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(HARDWARE_OVERRIDES_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return sanitizeOverrides(parsed);
  } catch {
    return {};
  }
}

function persistHardwareOverrides(overrides: HardwareOverrides): void {
  if (typeof window === 'undefined') return;
  try {
    const clean = sanitizeOverrides(overrides);
    if (!hasActiveOverrides(clean)) {
      window.localStorage.removeItem(HARDWARE_OVERRIDES_STORAGE_KEY);
    } else {
      window.localStorage.setItem(HARDWARE_OVERRIDES_STORAGE_KEY, JSON.stringify(clean));
    }
  } catch (error: unknown) {
    console.warn("[hardware-profile] failed to persist overrides:", error);
  }
}

export interface HardwareProfileState {
  browserHardware: HardwareInfo | null;
  browserDetected: boolean;
  detectingBrowser: boolean;
  overrides: HardwareOverrides;
  detectBrowser: () => Promise<void>;
  setDevicePreset: (deviceKey: string) => void;
  updateOverride: (patch: Partial<HardwareOverrides>) => void;
  resetOverrides: () => void;
}

export const useHardwareProfileStore = create<HardwareProfileState>()((set, get) => ({
  browserHardware: null,
  browserDetected: false,
  detectingBrowser: false,
  overrides: loadStoredHardwareOverrides(),

  detectBrowser: async () => {
    const state = get();
    if (state.browserDetected || state.detectingBrowser) return;
    set({ detectingBrowser: true });
    try {
      const detected = await detectBrowserHardware();
      set({ browserHardware: detected, browserDetected: true, detectingBrowser: false });
    } catch {
      set({ browserDetected: true, detectingBrowser: false });
    }
  },

  setDevicePreset: (deviceKey) => {
    if (deviceKey === 'auto' || !deviceKey.trim()) {
      persistHardwareOverrides({});
      set({ overrides: {} });
      return;
    }
    const preset = getDeviceOverrides(deviceKey);
    if (!preset) return;
    const prev = get().overrides;
    const next: HardwareOverrides = { ...preset };
    if (
      !preset.isAppleSilicon &&
      !preset.isUnifiedMemory &&
      preset.estimatedVRAM !== null &&
      prev.systemRAM !== undefined
    ) {
      next.systemRAM = prev.systemRAM;
    }
    const clean = sanitizeOverrides(next);
    persistHardwareOverrides(clean);
    set({ overrides: clean });
  },

  updateOverride: (patch) => {
    const next: HardwareOverrides = { ...get().overrides, ...patch };
    const clean = sanitizeOverrides(next);
    persistHardwareOverrides(clean);
    set({ overrides: clean });
  },

  resetOverrides: () => {
    persistHardwareOverrides({});
    set({ overrides: {} });
  },
}));

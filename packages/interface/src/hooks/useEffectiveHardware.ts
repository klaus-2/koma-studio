import { useEffect, useMemo } from 'react';

import {
  applyHardwareOverrides,
  hasActiveOverrides,
  resolveHardwareFromSources,
  type HardwareInfo,
  type HardwareOverrides,
} from '@/models/hardware-compatibility';
import { useAioPipelineStore } from '@/pages/dashboard/stores/aio-pipeline-store';
import { useHardwareProfileStore } from '@/stores/hardware-profile-store';

export interface EffectiveHardwareHandle {
  detectedHardware: HardwareInfo;
  effectiveHardware: HardwareInfo;
  overrides: HardwareOverrides;
  isManualOverride: boolean;
  isDetecting: boolean;
  setDevicePreset: (deviceKey: string) => void;
  updateOverride: (patch: Partial<HardwareOverrides>) => void;
  resetOverrides: () => void;
}

export function useEffectiveHardware(): EffectiveHardwareHandle {
  const deviceInfo = useAioPipelineStore((s) => s.aioDeviceInfo);
  const runtimeState = useAioPipelineStore((s) => s.aioMiniBackendRuntimeState);
  const browserHardware = useHardwareProfileStore((s) => s.browserHardware);
  const browserDetected = useHardwareProfileStore((s) => s.browserDetected);
  const detectingBrowser = useHardwareProfileStore((s) => s.detectingBrowser);
  const overrides = useHardwareProfileStore((s) => s.overrides);
  const detectBrowser = useHardwareProfileStore((s) => s.detectBrowser);
  const setDevicePreset = useHardwareProfileStore((s) => s.setDevicePreset);
  const updateOverride = useHardwareProfileStore((s) => s.updateOverride);
  const resetOverrides = useHardwareProfileStore((s) => s.resetOverrides);

  useEffect(() => {
    if (!browserDetected && !detectingBrowser) {
      void detectBrowser();
    }
  }, [browserDetected, detectingBrowser, detectBrowser]);

  const detectedHardware = useMemo(
    () =>
      resolveHardwareFromSources({
        deviceInfo,
        runtimeState,
        browserHw: browserHardware,
      }),
    [browserHardware, deviceInfo, runtimeState],
  );

  const isManualOverride = useMemo(() => hasActiveOverrides(overrides), [overrides]);

  const effectiveHardware = useMemo(
    () => applyHardwareOverrides(detectedHardware, overrides),
    [detectedHardware, overrides],
  );

  return {
    detectedHardware,
    effectiveHardware,
    overrides,
    isManualOverride,
    isDetecting: detectingBrowser && detectedHardware.source === 'unknown' && !isManualOverride,
    setDevicePreset,
    updateOverride,
    resetOverrides,
  };
}

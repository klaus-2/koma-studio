import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Cpu, RotateCcw, Search } from 'lucide-react';

import { useEffectiveHardware } from '@/hooks/useEffectiveHardware';
import { useI18n } from '@/i18n';
import {
  BW_OPTIONS,
  CPU_ONLY_DEVICE_KEY,
  DEVICE_CATEGORY_ORDER,
  GPU_COUNT_OPTIONS,
  RAM_OPTIONS,
  SYSTEM_RAM_OPTIONS,
  acceleratorCount,
  bandwidthIsLocked,
  buildDeviceOptions,
  buildSelectOptions,
  getDisplayName,
  usesUnifiedMemory,
  type DeviceOption,
} from '@/models/hardware-compatibility';

import styles from './styles.module.css';
import type { HardwareProfileBarProps } from './ModelManagerModal.types';

export type { HardwareProfileBarProps };

const CUSTOM_OPTION_VALUE = '__custom__';

interface NumericSpecSelectProps {
  id: string;
  label: string;
  ariaLabel: string;
  value: number | null;
  detectedValue: number | null;
  presets: readonly number[];
  min: number;
  max: number;
  disabled?: boolean;
  customLabel: string;
  formatValue: (v: number) => string;
  onChange: (value: number) => void;
}

const NumericSpecSelect = ({
  id,
  label,
  ariaLabel,
  value,
  detectedValue,
  presets,
  min,
  max,
  disabled = false,
  customLabel,
  formatValue,
  onChange,
}: NumericSpecSelectProps) => {
  const [editingCustom, setEditingCustom] = useState(false);
  const [draft, setDraft] = useState('');

  const options = useMemo(() => {
    const merged = buildSelectOptions(presets, detectedValue);
    if (value !== null && value > 0 && !merged.includes(value)) {
      return [...merged, value].sort((a, b) => a - b);
    }
    return merged;
  }, [detectedValue, presets, value]);

  const commitCustom = () => {
    setEditingCustom(false);
    const parsed = Math.round(Number(draft));
    if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
      onChange(parsed);
    }
  };

  return (
    <label className={styles.hwField} htmlFor={id}>
      <span className={styles.hwFieldLabel}>{label}</span>
      {editingCustom ? (
        <input
          id={id}
          type="number"
          className={styles.hwCustomInput}
          aria-label={ariaLabel}
          min={min}
          max={max}
          value={draft}
          autoFocus
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitCustom}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitCustom();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setEditingCustom(false);
            }
          }}
        />
      ) : (
        <select
          id={id}
          aria-label={ariaLabel}
          className={styles.hwSelect}
          disabled={disabled}
          value={value !== null ? String(value) : ''}
          onChange={(e) => {
            if (e.target.value === CUSTOM_OPTION_VALUE) {
              setDraft(value !== null ? String(value) : '');
              setEditingCustom(true);
              return;
            }
            const parsed = Number(e.target.value);
            if (Number.isFinite(parsed) && parsed > 0) onChange(parsed);
          }}
        >
          {value === null && <option value="">—</option>}
          {options.map((opt) => (
            <option key={opt} value={String(opt)}>
              {formatValue(opt)}
              {detectedValue !== null && opt === detectedValue ? ' ✱' : ''}
            </option>
          ))}
          <option value={CUSTOM_OPTION_VALUE}>{customLabel}</option>
        </select>
      )}
    </label>
  );
};

export const HardwareProfileBarClassic = ({ className }: HardwareProfileBarProps) => {
  const { t } = useI18n();
  const {
    detectedHardware,
    effectiveHardware,
    overrides,
    isManualOverride,
    isDetecting,
    setDevicePreset,
    updateOverride,
    resetOverrides,
  } = useEffectiveHardware();

  const [pickerOpen, setPickerOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const pickerRef = useRef<HTMLDivElement>(null);

  const allDevices = useMemo(() => buildDeviceOptions(), []);
  const groupedDevices = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const map = new Map<string, DeviceOption[]>();
    for (const opt of allDevices) {
      if (q && !opt.label.toLowerCase().includes(q) && !opt.category.toLowerCase().includes(q)) {
        continue;
      }
      const list = map.get(opt.category);
      if (list) list.push(opt);
      else map.set(opt.category, [opt]);
    }
    return DEVICE_CATEGORY_ORDER.filter((cat) => map.has(cat)).map((cat) => ({
      category: cat,
      items: map.get(cat) ?? [],
    }));
  }, [allDevices, searchQuery]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setPickerOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [pickerOpen]);

  const isUnified = usesUnifiedMemory(effectiveHardware);
  const isDiscreteGpu = !isUnified && effectiveHardware.estimatedVRAM !== null;
  const bwLocked = bandwidthIsLocked(effectiveHardware);
  const currentVram = isDiscreteGpu
    ? effectiveHardware.estimatedVRAM
    : effectiveHardware.totalUsableRAM;
  const detectedVram =
    !usesUnifiedMemory(detectedHardware) && detectedHardware.estimatedVRAM !== null
      ? detectedHardware.estimatedVRAM
      : detectedHardware.totalUsableRAM;

  const memoryLabel = effectiveHardware.isAppleSilicon
    ? t('modelManager.hardware.unifiedRam')
    : isDiscreteGpu
      ? t('modelManager.hardware.vram')
      : t('modelManager.hardware.ram');

  const displayName =
    effectiveHardware.source === 'unknown'
      ? isDetecting
        ? t('modelManager.hardware.status.detecting')
        : t('modelManager.hardware.status.unknown')
      : getDisplayName(effectiveHardware);

  const statusText = isManualOverride
    ? t('modelManager.hardware.status.manual')
    : isDetecting
      ? t('modelManager.hardware.status.detecting')
      : effectiveHardware.source === 'unknown'
        ? t('modelManager.hardware.status.unknown')
        : t('modelManager.hardware.status.detected');

  const handleSelectDevice = (deviceKey: string) => {
    setDevicePreset(deviceKey);
    setPickerOpen(false);
    setSearchQuery('');
  };

  return (
    <section
      className={[styles.hardwareBar, className ?? ''].filter(Boolean).join(' ')}
      aria-label={t('modelManager.hardware.title')}
      data-testid="hardware-profile-bar"
    >
      <div className={styles.hardwareBarHead}>
        <div className={styles.hardwareBarTitleGroup}>
          <Cpu size={13} aria-hidden="true" />
          <span className={styles.hardwareBarTitle}>{t('modelManager.hardware.title')}</span>
          <span
            className={
              isManualOverride ? styles.hardwareStatusManual : styles.hardwareStatusAuto
            }
          >
            {statusText}
          </span>
          {effectiveHardware.gpuEstimated &&
            !isManualOverride &&
            effectiveHardware.source !== 'unknown' && (
              <span
                className={styles.hardwareStatusManual}
                data-testid="hardware-estimated-badge"
              >
                {t('modelManager.hardware.status.estimated')}
              </span>
            )}
        </div>

        {isManualOverride && (
          <button
            type="button"
            className={styles.hwResetBtn}
            onClick={resetOverrides}
          >
            <RotateCcw size={11} aria-hidden="true" />
            {t('modelManager.hardware.reset')}
          </button>
        )}
      </div>

      <div className={styles.hardwareFields}>
        {}
        <div className={styles.hwField} ref={pickerRef}>
          <span className={styles.hwFieldLabel}>{t('modelManager.hardware.device')}</span>
          <div className={styles.hwPickerWrap}>
            <button
              type="button"
              className={styles.hwPickerTrigger}
              aria-haspopup="listbox"
              aria-expanded={pickerOpen}
              aria-label={t('modelManager.hardware.device')}
              onClick={() => setPickerOpen((prev) => !prev)}
            >
              <span className={styles.hwPickerTriggerText}>
                {displayName}
                {!isManualOverride && effectiveHardware.source !== 'unknown' ? ' ✱' : ''}
              </span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>

            {pickerOpen && (
              <div className={styles.hwPickerPopover} role="listbox">
                <div className={styles.hwPickerSearchWrap}>
                  <Search size={12} aria-hidden="true" />
                  <input
                    type="search"
                    className={styles.hwPickerSearch}
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t('modelManager.hardware.searchPlaceholder')}
                    aria-label={t('modelManager.hardware.searchPlaceholder')}
                    autoFocus
                  />
                </div>
                <div className={styles.hwPickerList}>
                  {!searchQuery.trim() && (
                    <>
                      <button
                        type="button"
                        className={[
                          styles.hwPickerOption,
                          !overrides.device ? styles.hwPickerOptionActive : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        onClick={() => handleSelectDevice('auto')}
                      >
                        {t('modelManager.hardware.autoOption')}
                      </button>
                      <button
                        type="button"
                        className={[
                          styles.hwPickerOption,
                          overrides.device === CPU_ONLY_DEVICE_KEY
                            ? styles.hwPickerOptionActive
                            : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        onClick={() => handleSelectDevice(CPU_ONLY_DEVICE_KEY)}
                      >
                        {t('modelManager.hardware.cpuOnlyOption')}
                      </button>
                    </>
                  )}
                  {groupedDevices.length === 0 ? (
                    <p className={styles.hwPickerEmpty}>
                      {t('modelManager.hardware.noMatchingDevices')}
                    </p>
                  ) : (
                    groupedDevices.map((group) => (
                      <div key={group.category} className={styles.hwPickerGroup}>
                        <div className={styles.hwPickerGroupLabel}>{group.category}</div>
                        {group.items.map((item) => (
                          <button
                            key={item.value}
                            type="button"
                            className={[
                              styles.hwPickerOption,
                              overrides.device === item.value ? styles.hwPickerOptionActive : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            onClick={() => handleSelectDevice(item.value)}
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        {}
        {isDiscreteGpu && (
          <label className={styles.hwField} htmlFor="hw-classic-gpu-count">
            <span className={styles.hwFieldLabel}>{t('modelManager.hardware.gpuCount')}</span>
            <select
              id="hw-classic-gpu-count"
              aria-label={t('modelManager.hardware.gpuCount')}
              className={styles.hwSelect}
              value={String(acceleratorCount(effectiveHardware))}
              onChange={(e) => {
                const count = Number(e.target.value);
                if (Number.isFinite(count) && count >= 1) {
                  updateOverride({ gpuCount: count });
                }
              }}
            >
              {GPU_COUNT_OPTIONS.map((count) => (
                <option key={count} value={String(count)}>
                  ×{count}
                </option>
              ))}
            </select>
          </label>
        )}

        {}
        <NumericSpecSelect
          id="hw-classic-vram"
          label={memoryLabel}
          ariaLabel={memoryLabel}
          value={currentVram}
          detectedValue={detectedVram}
          presets={RAM_OPTIONS}
          min={1}
          max={1024}
          customLabel={t('modelManager.hardware.customOption')}
          formatValue={(v) => `${v} GB`}
          onChange={(v) =>
            updateOverride(
              isDiscreteGpu ? { ramGB: v, estimatedVRAM: v } : { ramGB: v },
            )
          }
        />

        {}
        <NumericSpecSelect
          id="hw-classic-bw"
          label={t('modelManager.hardware.bandwidth')}
          ariaLabel={t('modelManager.hardware.bandwidth')}
          value={effectiveHardware.memoryBandwidth}
          detectedValue={detectedHardware.memoryBandwidth}
          presets={BW_OPTIONS}
          min={10}
          max={10000}
          disabled={bwLocked}
          customLabel={t('modelManager.hardware.customOption')}
          formatValue={(v) => `${v} GB/s`}
          onChange={(v) => updateOverride({ memoryBandwidth: v })}
        />

        {}
        {!isUnified && (
          <NumericSpecSelect
            id="hw-classic-sysram"
            label={t('modelManager.hardware.systemRam')}
            ariaLabel={t('modelManager.hardware.systemRam')}
            value={effectiveHardware.systemRAM}
            detectedValue={detectedHardware.systemRAM}
            presets={SYSTEM_RAM_OPTIONS}
            min={2}
            max={2048}
            customLabel={t('modelManager.hardware.customOption')}
            formatValue={(v) => `${v} GB`}
            onChange={(v) => updateOverride({ systemRAM: v })}
          />
        )}
      </div>
    </section>
  );
};

export default HardwareProfileBarClassic;

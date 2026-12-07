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

import type { HardwareProfileBarProps } from '../ModelManagerModal.types';

const CUSTOM_OPTION_VALUE = '__custom__';

const selectCls =
  'panel-cut-sm appearance-none border border-paper/15 bg-ink px-2.5 py-1 font-mono text-[11px] text-paper/85 focus-visible:outline focus-visible:outline-2 focus-visible:outline-crimson disabled:cursor-not-allowed disabled:opacity-45';

interface NumericSpecSelectNoirProps {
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

const NumericSpecSelectNoir = ({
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
}: NumericSpecSelectNoirProps) => {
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
    <label className="flex flex-col gap-1" htmlFor={id}>
      <span className="font-mono text-[9px] uppercase tracking-[0.22em] text-paper/40">
        {label}
      </span>
      {editingCustom ? (
        <input
          id={id}
          type="number"
          className="panel-cut-sm w-24 border border-crimson/60 bg-ink px-2 py-1 font-mono text-[11px] text-paper focus:outline-none"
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
          className={selectCls}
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

export const HardwareProfileBarNoir = ({ className }: HardwareProfileBarProps) => {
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
      className={`border-t border-paper/8 bg-ink/80 px-5 py-2.5 ${className ?? ''}`.trim()}
      aria-label={t('modelManager.hardware.title')}
      data-testid="hardware-profile-bar"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Cpu size={12} className="text-crimson" aria-hidden="true" />
          <span className="font-mono text-[10px] font-bold uppercase tracking-[0.22em] text-paper/75">
            {t('modelManager.hardware.title')}
          </span>
          <span
            className={`border px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.16em] ${
              isManualOverride
                ? 'border-gold/50 bg-gold/10 text-gold'
                : 'border-mint/40 bg-mint/10 text-mint'
            }`}
          >
            {statusText}
          </span>
          {effectiveHardware.gpuEstimated &&
            !isManualOverride &&
            effectiveHardware.source !== 'unknown' && (
              <span
                className="border border-gold/50 bg-gold/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.16em] text-gold"
                data-testid="hardware-estimated-badge"
              >
                {t('modelManager.hardware.status.estimated')}
              </span>
            )}
        </div>

        {isManualOverride && (
          <button
            type="button"
            onClick={resetOverrides}
            className="panel-cut-sm inline-flex items-center gap-1 border border-paper/20 px-2 py-0.5 font-mono text-[9px] uppercase tracking-[0.16em] text-paper/65 transition-colors hover:border-crimson/50 hover:text-paper"
          >
            <RotateCcw size={10} aria-hidden="true" />
            {t('modelManager.hardware.reset')}
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-end gap-2.5">
        {}
        <div className="relative flex min-w-[190px] flex-1 flex-col gap-1 sm:flex-initial" ref={pickerRef}>
          <span className="font-mono text-[9px] uppercase tracking-[0.22em] text-paper/40">
            {t('modelManager.hardware.device')}
          </span>
          <button
            type="button"
            aria-haspopup="listbox"
            aria-expanded={pickerOpen}
            aria-label={t('modelManager.hardware.device')}
            onClick={() => setPickerOpen((prev) => !prev)}
            className="panel-cut-sm inline-flex items-center justify-between gap-2 border border-paper/15 bg-ink px-2.5 py-1 font-mono text-[11px] text-paper/85 hover:border-crimson/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-crimson"
          >
            <span className="truncate">
              {displayName}
              {!isManualOverride && effectiveHardware.source !== 'unknown' ? ' ✱' : ''}
            </span>
            <ChevronDown size={12} className="shrink-0 text-paper/45" aria-hidden="true" />
          </button>

          {pickerOpen && (
            <div
              role="listbox"
              className="panel-cut-sm absolute left-0 top-full z-[130] mt-1 w-72 border border-paper/20 bg-ink shadow-2xl"
            >
              <div className="flex items-center gap-1.5 border-b border-paper/10 px-2.5 py-1.5">
                <Search size={12} className="shrink-0 text-paper/40" aria-hidden="true" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('modelManager.hardware.searchPlaceholder')}
                  aria-label={t('modelManager.hardware.searchPlaceholder')}
                  autoFocus
                  className="w-full bg-transparent font-mono text-[11px] text-paper placeholder:text-paper/35 focus:outline-none"
                />
              </div>
              <div className="koma-noir-scrollbar max-h-60 overflow-y-auto py-1">
                {!searchQuery.trim() && (
                  <>
                    <button
                      type="button"
                      onClick={() => handleSelectDevice('auto')}
                      className={`block w-full px-3 py-1.5 text-start font-mono text-[11px] transition-colors hover:bg-paper/10 ${
                        !overrides.device ? 'bg-crimson/15 text-crimson' : 'text-paper/80'
                      }`}
                    >
                      {t('modelManager.hardware.autoOption')}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSelectDevice(CPU_ONLY_DEVICE_KEY)}
                      className={`block w-full px-3 py-1.5 text-start font-mono text-[11px] transition-colors hover:bg-paper/10 ${
                        overrides.device === CPU_ONLY_DEVICE_KEY
                          ? 'bg-crimson/15 text-crimson'
                          : 'text-paper/80'
                      }`}
                    >
                      {t('modelManager.hardware.cpuOnlyOption')}
                    </button>
                  </>
                )}
                {groupedDevices.length === 0 ? (
                  <p className="px-3 py-2 font-mono text-[10px] text-paper/40">
                    {t('modelManager.hardware.noMatchingDevices')}
                  </p>
                ) : (
                  groupedDevices.map((group) => (
                    <div key={group.category} className="mt-1">
                      <div className="px-3 py-1 font-mono text-[9px] font-bold uppercase tracking-[0.2em] text-crimson/80">
                        {group.category}
                      </div>
                      {group.items.map((item) => (
                        <button
                          key={item.value}
                          type="button"
                          onClick={() => handleSelectDevice(item.value)}
                          className={`block w-full px-3 py-1 text-start font-mono text-[11px] transition-colors hover:bg-paper/10 ${
                            overrides.device === item.value
                              ? 'bg-crimson/15 text-crimson'
                              : 'text-paper/75'
                          }`}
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

        {}
        {isDiscreteGpu && (
          <label className="flex flex-col gap-1" htmlFor="hw-noir-gpu-count">
            <span className="font-mono text-[9px] uppercase tracking-[0.22em] text-paper/40">
              {t('modelManager.hardware.gpuCount')}
            </span>
            <select
              id="hw-noir-gpu-count"
              aria-label={t('modelManager.hardware.gpuCount')}
              className={selectCls}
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
        <NumericSpecSelectNoir
          id="hw-noir-vram"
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
        <NumericSpecSelectNoir
          id="hw-noir-bw"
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
          <NumericSpecSelectNoir
            id="hw-noir-sysram"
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

export default HardwareProfileBarNoir;

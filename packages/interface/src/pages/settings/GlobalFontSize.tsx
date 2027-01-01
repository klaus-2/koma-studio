import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { saveTypographyPresetState } from '../../typography/presets';
import { FONT_SIZE_LIMIT, RENDER_SIZE_MIN } from '../../utils/renderSizeDefaults';
import { useRegionEditorStore } from '../dashboard/stores/region-editor-store';
import { InkToggle, inputCls } from './noir/primitives';

const saveFixedFontSize = (fixedFontSize: number | undefined): void => {
  const { typographyPresetState, setTypographyPresetState } = useRegionEditorStore.getState();
  setTypographyPresetState(saveTypographyPresetState({ ...typographyPresetState, fixedFontSize }));
};

const saveFitTextToBubble = (fitTextToBubble: boolean): void => {
  const { typographyPresetState, setTypographyPresetState } = useRegionEditorStore.getState();
  setTypographyPresetState(saveTypographyPresetState({ ...typographyPresetState, fitTextToBubble }));
};

export function FitTextToBubbleToggle({
  noir = false,
  compact = false,
}: {
  noir?: boolean;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const enabled = useRegionEditorStore(
    (state) => state.typographyPresetState.fitTextToBubble !== false,
  );
  const label = t('renderPreview.fitToBubble');
  const hint = t('renderPreview.fitToBubbleHint');

  if (noir) {
    return (
      <div
        className={
          compact
            ? 'flex flex-col gap-1 py-1'
            : 'panel-cut-sm flex flex-col gap-1.5 border border-paper/10 bg-ink/50 px-3.5 py-2.5'
        }
        data-tour="fit-text-to-bubble"
      >
        <div className="flex items-center gap-3">
          <InkToggle checked={enabled} onChange={saveFitTextToBubble} label={label} />
          <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-paper/80">{label}</span>
        </div>
        <p className="font-mono text-[10px] text-paper/50">{hint}</p>
      </div>
    );
  }
  return (
    <div className={compact ? 'flex flex-col gap-1 py-1' : 'flex flex-col gap-1 text-sm'} data-tour="fit-text-to-bubble">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => saveFitTextToBubble(event.currentTarget.checked)}
        />
        {label}
      </label>
      <p className="koma-aio-hint">{hint}</p>
    </div>
  );
}

export function GlobalFontSize({ noir = false }: { noir?: boolean }) {
  const { t } = useI18n();
  const size = useRegionEditorStore((state) => state.typographyPresetState.fixedFontSize);
  const [draft, setDraft] = useState(size === undefined ? '' : String(size));

  useEffect(() => {
    setDraft(size === undefined ? '' : String(size));
  }, [size]);

  const commitDraft = () => {
    if (size === undefined) return;
    const parsed = Number(draft.trim());
    if (!Number.isInteger(parsed) || parsed < RENDER_SIZE_MIN || parsed > FONT_SIZE_LIMIT) {
      setDraft(String(size));
      return;
    }
    if (parsed !== size) saveFixedFontSize(parsed);
  };

  const label = t('renderPreview.globalSize');
  return (
    <div className="flex flex-col gap-2">
      <div
        className={
          noir
            ? 'panel-cut-sm flex flex-wrap items-center justify-between gap-3 border border-paper/10 bg-ink/50 px-3.5 py-2.5'
            : 'flex flex-wrap items-center gap-3 text-sm'
        }
        data-tour="global-font-size"
      >
        {noir ? (
          <div className="flex items-center gap-3">
            <InkToggle
              checked={size !== undefined}
              onChange={(checked) => saveFixedFontSize(checked ? 32 : undefined)}
              label={label}
            />
            <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-paper/80">{label}</span>
          </div>
        ) : (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={size !== undefined}
              onChange={(event) => saveFixedFontSize(event.currentTarget.checked ? 32 : undefined)}
            />
            {label}
          </label>
        )}
        {size !== undefined && (
          <label className="flex items-center gap-1.5">
            <input
              type="number"
              aria-label={label}
              value={draft}
              min={RENDER_SIZE_MIN}
              max={FONT_SIZE_LIMIT}
              step={1}
              className={noir ? `${inputCls} !w-20 !py-1 text-right` : 'w-20 rounded border border-current/30 bg-transparent px-2 py-1'}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setDraft(value);
                const parsed = Number(value.trim());
                if (value.trim() !== '' && Number.isInteger(parsed) && parsed >= RENDER_SIZE_MIN && parsed <= FONT_SIZE_LIMIT && parsed !== size) {
                  saveFixedFontSize(parsed);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur();
              }}
              onBlur={commitDraft}
            />
            <span className={noir ? 'font-mono text-[10px] text-paper/60' : ''}>px</span>
          </label>
        )}
      </div>
      <FitTextToBubbleToggle noir={noir} />
    </div>
  );
}

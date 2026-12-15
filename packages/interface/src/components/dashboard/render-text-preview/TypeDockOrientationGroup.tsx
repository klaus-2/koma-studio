import type { RenderTextDirection, RenderTextStyle } from '../../../typography/renderStyle';
import { normalizeTextDirection } from '../../../utils/renderText.direction';
import { cn } from '../../../lib/utils';

type TranslateFn = (key: string) => string;

interface TypeDockOrientationGroupProps {
  readonly style: RenderTextStyle;
  readonly updateStyle: (updater: (current: RenderTextStyle) => RenderTextStyle) => void;
  readonly t: TranslateFn;
}

const DIRECTION_OPTIONS: ReadonlyArray<{
  readonly value: RenderTextDirection;
  readonly labelKey: string;
  readonly shortLabel: string;
}> = [
  { value: 'auto', labelKey: 'renderPreview.dirAuto', shortLabel: 'A' },
  { value: 'ltr', labelKey: 'renderPreview.dirLtr', shortLabel: 'LTR' },
  { value: 'rtl', labelKey: 'renderPreview.dirRtl', shortLabel: 'RTL' },
];

export const TypeDockOrientationGroup = ({
  style,
  updateStyle,
  t,
}: TypeDockOrientationGroupProps) => {
  const activeDirection = normalizeTextDirection(style.textDirection);
  return (
    <>
      <div
        className="koma-type-dock__icon-group"
        role="group"
        aria-label={t('renderPreview.textOrientation')}
      >
        <button
          type="button"
          className={cn(
            'koma-type-dock__icon-btn',
            style.textOrientation !== 'vertical' && 'koma-type-dock__icon-btn--active',
          )}
          aria-pressed={style.textOrientation !== 'vertical'}
          onClick={() => updateStyle((s) => ({ ...s, textOrientation: 'horizontal' }))}
          aria-label={t('renderPreview.horizontal')}
          title={t('renderPreview.horizontal')}
        >
          <span className="koma-type-dock__icon-text">{t('renderPreview.iconHorizontal')}</span>
        </button>
        <button
          type="button"
          className={cn(
            'koma-type-dock__icon-btn',
            style.textOrientation === 'vertical' && 'koma-type-dock__icon-btn--active',
          )}
          aria-pressed={style.textOrientation === 'vertical'}
          onClick={() => updateStyle((s) => ({ ...s, textOrientation: 'vertical' }))}
          aria-label={t('renderPreview.vertical')}
          title={t('renderPreview.vertical')}
        >
          <span className="koma-type-dock__icon-text">{t('renderPreview.iconVertical')}</span>
        </button>
        <button
          type="button"
          className={cn(
            'koma-type-dock__icon-btn',
            style.textPathMode === 'circular' && 'koma-type-dock__icon-btn--active',
          )}
          aria-pressed={style.textPathMode === 'circular'}
          onClick={() =>
            updateStyle((s) => ({
              ...s,
              textPathMode: s.textPathMode === 'circular' ? 'normal' : 'circular',
            }))
          }
          aria-label={t('renderPreview.circular')}
          title={t('renderPreview.circularText')}
        >
          <span className="koma-type-dock__icon-text">{t('renderPreview.iconCircular')}</span>
        </button>
      </div>

      <span className="koma-type-dock__pipe" aria-hidden="true" />

      <div
        className="koma-type-dock__icon-group"
        role="group"
        aria-label={t('renderPreview.textDirection')}
      >
        {DIRECTION_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className={cn(
              'koma-type-dock__icon-btn',
              activeDirection === opt.value && 'koma-type-dock__icon-btn--active',
            )}
            aria-pressed={activeDirection === opt.value}
            onClick={() => updateStyle((s) => ({ ...s, textDirection: opt.value }))}
            aria-label={t(opt.labelKey)}
            title={t(opt.labelKey)}
          >
            <span className="koma-type-dock__icon-text">{opt.shortLabel}</span>
          </button>
        ))}
      </div>
    </>
  );
};

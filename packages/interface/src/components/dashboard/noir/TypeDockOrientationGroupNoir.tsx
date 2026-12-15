import type { RenderTextDirection, RenderTextStyle } from '../../../typography/renderStyle';
import { normalizeTextDirection } from '../../../utils/renderText.direction';
import { cn } from '../../../lib/utils';

type TranslateFn = (key: string) => string;

interface TypeDockOrientationGroupNoirProps {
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

const iconBtnCls = (active: boolean): string =>
  cn(
    'grid h-7 min-w-0 flex-1 place-items-center px-0.5 transition-colors',
    active ? 'bg-crimson text-ink' : 'text-paper-dim hover:text-paper',
  );

export const TypeDockOrientationGroupNoir = ({
  style,
  updateStyle,
  t,
}: TypeDockOrientationGroupNoirProps) => {
  const activeDirection = normalizeTextDirection(style.textDirection);
  return (
    <div className="col-span-2 grid grid-cols-2 gap-1.5">
      <div className="panel-cut-sm flex h-7 min-w-0 bg-ink-3" role="group" aria-label={t('renderPreview.textOrientation')}>
        <button
          type="button"
          className={iconBtnCls(style.textOrientation !== 'vertical')}
          aria-pressed={style.textOrientation !== 'vertical'}
          onClick={() => updateStyle((s) => ({ ...s, textOrientation: 'horizontal' }))}
          aria-label={t('renderPreview.horizontal')}
          title={t('renderPreview.horizontal')}
        >
          <span className="font-mono text-[10px] font-bold">{t('renderPreview.iconHorizontal')}</span>
        </button>
        <button
          type="button"
          className={iconBtnCls(style.textOrientation === 'vertical')}
          aria-pressed={style.textOrientation === 'vertical'}
          onClick={() => updateStyle((s) => ({ ...s, textOrientation: 'vertical' }))}
          aria-label={t('renderPreview.vertical')}
          title={t('renderPreview.vertical')}
        >
          <span className="font-mono text-[10px] font-bold">{t('renderPreview.iconVertical')}</span>
        </button>
        <button
          type="button"
          className={iconBtnCls(style.textPathMode === 'circular')}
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
          <span className="font-mono text-[10px] font-bold">{t('renderPreview.iconCircular')}</span>
        </button>
      </div>

      <div className="panel-cut-sm flex h-7 min-w-0 bg-ink-3" role="group" aria-label={t('renderPreview.textDirection')}>
        {DIRECTION_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className={iconBtnCls(activeDirection === opt.value)}
            aria-pressed={activeDirection === opt.value}
            onClick={() => updateStyle((s) => ({ ...s, textDirection: opt.value }))}
            aria-label={t(opt.labelKey)}
            title={t(opt.labelKey)}
          >
            <span className="font-mono text-[9.5px] font-bold">{opt.shortLabel}</span>
          </button>
        ))}
      </div>
    </div>
  );
};

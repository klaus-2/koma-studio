import { useMemo, useState } from 'react';
import { useI18n } from '../../../i18n';
import { filterRegionsByConfidence, reorderRegionList } from './ocrTriageModel';
import type { OcrTriageReadingOrderPanelProps } from './OcrTriageReadingOrderPanelClassic';

export default function OcrTriageReadingOrderPanelNoir({
  regions,
  onReorder,
  onSelectRegion,
}: OcrTriageReadingOrderPanelProps) {
  const { t } = useI18n();
  const [maxConfidence, setMaxConfidence] = useState(1.0);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const items = useMemo(
    () => filterRegionsByConfidence(regions, maxConfidence),
    [regions, maxConfidence],
  );

  return (
    <div className="panel-cut flex flex-col gap-2 border border-paper/15 bg-ink/70 p-3 font-mono text-xs text-paper">
      <div className="flex items-center justify-between gap-2">
        <span className="font-bold uppercase tracking-wider text-paper">
          {t('dashboard.readingOrder.title')}
        </span>
        <label className="flex items-center gap-2 text-[10px] text-paper/70">
          <span>{t('dashboard.readingOrder.confidenceFilter')}</span>
          <input
            type="range"
            min={0.1}
            max={1}
            step={0.05}
            value={maxConfidence}
            onChange={(e) => setMaxConfidence(Number(e.target.value))}
            className="w-20 accent-crimson"
          />
          <span>{Math.round(maxConfidence * 100)}%</span>
        </label>
      </div>
      <div className="koma-noir-scrollbar max-h-64 overflow-y-auto">
        {items.map((item) => (
          <div
            key={item.regionId}
            draggable
            onDragStart={() => setDragIndex(item.index - 1)}
            onDragOver={(e) => e.preventDefault()}
            onDrop={() => {
              if (dragIndex !== null) {
                onReorder(reorderRegionList(regions, dragIndex, item.index - 1));
                setDragIndex(null);
              }
            }}
            onClick={() => onSelectRegion(item.regionId)}
            className="flex cursor-pointer items-center justify-between gap-2 border-b border-paper/10 py-1.5 hover:bg-paper/[0.04]"
          >
            <span className="font-bold text-crimson">#{item.index}</span>
            <span className="flex-1 truncate text-paper/85">
              {item.recognizedText || item.translatedText}
            </span>
            <span className="text-[10px] text-paper/55">
              {Math.round(item.confidence * 100)}%
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

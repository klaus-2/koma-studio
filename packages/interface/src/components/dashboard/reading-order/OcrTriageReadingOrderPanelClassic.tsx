import { useMemo, useState } from 'react';
import type { AioTextRegion } from '../../../types/dashboard.types';
import { useI18n } from '../../../i18n';
import { filterRegionsByConfidence, reorderRegionList } from './ocrTriageModel';

export interface OcrTriageReadingOrderPanelProps {
  regions: readonly AioTextRegion[];
  onReorder: (nextRegions: AioTextRegion[]) => void;
  onSelectRegion: (regionId: string) => void;
}

export function OcrTriageReadingOrderPanelClassic({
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
    <div className="flex flex-col gap-2 rounded border border-current/15 p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">{t('dashboard.readingOrder.title')}</span>
        <label className="flex items-center gap-1.5">
          <span>{t('dashboard.readingOrder.confidenceFilter')}</span>
          <input
            type="range"
            min={0.1}
            max={1}
            step={0.05}
            value={maxConfidence}
            onChange={(e) => setMaxConfidence(Number(e.target.value))}
          />
          <span>{Math.round(maxConfidence * 100)}%</span>
        </label>
      </div>
      <div className="max-h-64 overflow-y-auto">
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
            className="flex cursor-pointer items-center justify-between gap-2 border-b border-current/10 py-1.5"
          >
            <span className="font-mono font-semibold">#{item.index}</span>
            <span className="flex-1 truncate">{item.recognizedText || item.translatedText}</span>
            <span className="font-mono opacity-70">{Math.round(item.confidence * 100)}%</span>
          </div>
        ))}
      </div>
    </div>
  );
}

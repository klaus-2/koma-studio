import { hasDirectoryPicker } from '@shared/fs-access';

import type { WatermarkDraft } from './watermarkTypes';

const sanitizeFileStem = (value: string): string =>
  value
    .replace(/\.[^.]+$/u, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'watermark';

const getOutputExtension = (outputType: string): string => {
  if (outputType === 'image/jpeg' || outputType === 'jpeg') return 'jpg';
  if (outputType === 'image/png' || outputType === 'png') return 'png';
  if (outputType === 'image/webp' || outputType === 'webp') return 'webp';
  return 'png';
};

export const buildWatermarkOutputName = (
  originalName: string,
  draft: WatermarkDraft,
  outputType: string,
): string =>
  `${sanitizeFileStem(originalName)}-${sanitizeFileStem(draft.baseName || 'watermark')}.${getOutputExtension(outputType)}`;

export const supportsWatermarkDirectorySave = (): boolean =>
  typeof window !== 'undefined' && hasDirectoryPicker(window);

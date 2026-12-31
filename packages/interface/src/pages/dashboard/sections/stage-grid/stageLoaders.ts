import { memoLoad } from '../../../../utils/lazyModule';

export const loadRenderTextPreview = memoLoad(() => import('../../../../components/dashboard/RenderTextPreview'));
export const loadTextDetectionPreview = memoLoad(() => import('../../../../components/dashboard/TextDetectionPreview'));
export const loadTranslatorTextStage = memoLoad(() => import('../TranslatorTextStage'));

export function preloadStageHeavyModules() {
  void Promise.all([loadRenderTextPreview(), loadTextDetectionPreview(), loadTranslatorTextStage()])
    .catch((error: unknown) => console.warn('Stage preload failed', error));
}

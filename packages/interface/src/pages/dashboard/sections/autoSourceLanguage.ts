import { useEffect, useMemo } from 'react';

import {
  AUTO_SOURCE_LANGUAGE_OPTIONS,
  isHibiGlobalOcrModelKey,
  SOURCE_LANGUAGE_OPTIONS,
  type AioLanguageOption,
  type AioStageOption,
} from '../../../models/aioStageCatalog';
import { DEFAULT_SOURCE_LANGUAGE } from '../../../models/aioStageCatalog.data';
import { isCustomModelSelectionKey } from '../../../utils/customLlm';
import { useAioPipelineStore } from '../stores/aio-pipeline-store';

interface UseAioAutoSourceOptionsArgs {
  readonly aioAiActive: boolean;
  readonly translateStepEnabled: boolean;
  readonly selectedOcrModel: AioStageOption | null;
  readonly selectedLegacyTranslationOption: AioStageOption | null;
}

export function useAioAutoSourceLanguageOptions({
  aioAiActive,
  translateStepEnabled,
  selectedOcrModel,
  selectedLegacyTranslationOption,
}: UseAioAutoSourceOptionsArgs): {
  readonly aioSourceLanguageOptions: AioLanguageOption[];
  readonly cleanerSourceLanguageOptions: AioLanguageOption[];
} {
  const defaultSourceOptions = useAioPipelineStore((s) => s.aioLanguageOptions.source);
  const aioStageSelection = useAioPipelineStore((s) => s.aioStageSelection);
  const aioSrcLang = useAioPipelineStore((s) => s.aioSrcLang);
  const setAioSrcLang = useAioPipelineStore((s) => s.setAioSrcLang);
  const ocrSupportsAutoSource = Boolean(
    isHibiGlobalOcrModelKey(aioStageSelection.recognizeText) &&
      (selectedOcrModel?.supportsAutoSource ?? true),
  );
  const translationSupportsAutoSource = Boolean(
    !translateStepEnabled ||
      selectedLegacyTranslationOption?.supportsAutoSource ||
      isCustomModelSelectionKey(aioStageSelection.getTranslations),
  );
  const allowAioAutoSource =
    !aioAiActive && ocrSupportsAutoSource && translationSupportsAutoSource;

  useEffect(() => {
    if (aioSrcLang === 'auto' && !allowAioAutoSource) {
      setAioSrcLang(DEFAULT_SOURCE_LANGUAGE);
    }
  }, [aioSrcLang, allowAioAutoSource, setAioSrcLang]);

  const aioSourceLanguageOptions = useMemo(
    () =>
      allowAioAutoSource ? AUTO_SOURCE_LANGUAGE_OPTIONS : defaultSourceOptions,
    [allowAioAutoSource, defaultSourceOptions],
  );
  const cleanerSourceLanguageOptions = useMemo(
    () =>
      ocrSupportsAutoSource
        ? AUTO_SOURCE_LANGUAGE_OPTIONS
        : defaultSourceOptions,
    [defaultSourceOptions, ocrSupportsAutoSource],
  );

  return { aioSourceLanguageOptions, cleanerSourceLanguageOptions };
}

export function resolveTranslatorAllowAutoSource(
  workspaceMode: string,
  recognizeTextKey: string,
  translationKey: string,
  availableOcrOptions: readonly AioStageOption[],
  availableTranslationOptions: readonly AioStageOption[],
): boolean {
  const translationSupportsAuto = availableTranslationOptions.some(
    (option) =>
      option.key === translationKey &&
      option.available &&
      (option.supportsAutoSource || isCustomModelSelectionKey(translationKey)),
  );
  if (workspaceMode === 'text') {
    return translationSupportsAuto;
  }
  const ocrSupportsAuto = availableOcrOptions.some(
    (option) =>
      option.key === recognizeTextKey &&
      option.available &&
      option.supportsAutoSource,
  );
  return workspaceMode === 'visual' && ocrSupportsAuto && translationSupportsAuto;
}

export function useCleanerAutoSourceLanguageOptions(
  recognizeTextKey: string,
  availableOcrOptions: readonly AioStageOption[],
  cleanerSrcLang: string,
  setCleanerSrcLang: (value: string) => void,
): AioLanguageOption[] {
  const allowAuto = Boolean(
    isHibiGlobalOcrModelKey(recognizeTextKey) &&
      availableOcrOptions.some(
        (option) =>
          option.key === recognizeTextKey &&
          option.available &&
          option.supportsAutoSource,
      ),
  );

  useEffect(() => {
    if (cleanerSrcLang === 'auto' && !allowAuto) {
      setCleanerSrcLang(DEFAULT_SOURCE_LANGUAGE);
    }
  }, [allowAuto, cleanerSrcLang, setCleanerSrcLang]);

  return allowAuto ? AUTO_SOURCE_LANGUAGE_OPTIONS : SOURCE_LANGUAGE_OPTIONS;
}

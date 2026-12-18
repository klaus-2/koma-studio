// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useThemeStore } from '@koma/ui/stores/theme-store';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { DEFAULT_LLM_REQUEST_SETTINGS } from '@/utils/customLlm';
import { modelStore } from '../../../stores/model-store';
import { useLlmProvidersStore } from '../stores/llm-providers-store';
import { useTranslatorStore } from '../stores/translator-store';
import { useWorksStore } from '../stores/works-store';
import TranslatorToolsPanelSection from './TranslatorToolsPanel';

type SectionProps = React.ComponentProps<typeof TranslatorToolsPanelSection>;

const baseProps = (): SectionProps => ({
  translatorAvailableOcrStageOptions: [],
  selectedTranslatorOcrCloudOption: null,
  selectedOcrStatusText: null,
  availableTranslationStageOptions: [],
  selectedTranslationModelState: null,
  selectedCustomTranslationProfile: null,
  selectedLegacyTranslationOption: null,
  translatorSelectedLocalTranslationCompatible: true,
  selectedTranslatorSfxCleanOption: null,
  formatAioStageOptionLabel: () => '',
  resolveLocalModelFocusForStage: () => null,
  openModelManagerForStage: () => undefined,
  cleanerAiOptionsForSelect: [],
  selectTranslatorSfxCleanModel: () => undefined,
  showLlmSettingsPanel: false,
  translatorTextImportRef: { current: null },
  translatorImageImportRef: { current: null },
  runTranslatorText: async () => undefined,
  processTranslatorVisual: async () => undefined,
  handleTranslatorTextImport: () => undefined,
  handleTranslatorImageUpload: () => undefined,
  activeId: null,
  retranslateTranslatorRegions: async () => undefined,
});

beforeAll(() => {
  setDesktopBridgeProvider({ desktop: null, isDesktopRuntime: () => false });
});

beforeEach(() => {
  modelStore.reset();
  useTranslatorStore.setState({ srcLang: 'ja', tgtLang: 'en' });
  useLlmProvidersStore.setState({
    llmSettings: {
      ...DEFAULT_LLM_REQUEST_SETTINGS,
      glossary: [{ source: '선배', target: 'sunbae', never_translate: false }],
    },
  });
  useWorksStore.setState({ works: [] });
});

afterEach(cleanup);

describe('Translator individual glossary access', () => {
  it.each([
    { family: 'classic' as const, label: 'classic' },
    { family: 'noir' as const, label: 'noir' },
  ])('is independent from Custom AI in $label theme', ({ family }) => {
    useThemeStore.setState({ family });
    render(
      <I18nProvider>
        <TranslatorToolsPanelSection {...baseProps()} />
      </I18nProvider>,
    );

    expect(
      screen.queryByRole('button', { name: 'Custom AI' }),
    ).not.toBeInTheDocument();

    const glossaryToggle = screen.getByRole('button', { name: 'Glossary' });
    fireEvent.click(glossaryToggle);
    expect(glossaryToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Work glossary')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Enforce translation' })).toBeInTheDocument();
  });
});

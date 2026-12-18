// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { DEFAULT_LLM_REQUEST_SETTINGS } from '@/utils/customLlm';
import { useLlmProvidersStore } from '../stores/llm-providers-store';
import { useWorksStore } from '../stores/works-store';
import GlossarySettingsPanel from './GlossarySettingsPanel';

const renderPanel = (noir: boolean) =>
  render(
    <I18nProvider>
      <GlossarySettingsPanel noir={noir} />
    </I18nProvider>,
  );

beforeAll(() => {
  setDesktopBridgeProvider({ desktop: null });
});

beforeEach(() => {
  useLlmProvidersStore.setState({
    llmSettings: {
      ...DEFAULT_LLM_REQUEST_SETTINGS,
      glossary: [{ source: '선배', target: 'sunbae', never_translate: false }],
    },
  });
  useWorksStore.setState({ works: [] });
});

afterEach(cleanup);

describe('GlossarySettingsPanel', () => {
  it.each([
    { noir: false, label: 'classic' },
    { noir: true, label: 'noir' },
  ])('renders global and per-work glossaries in $label theme', ({ noir }) => {
    renderPanel(noir);

    expect(screen.getByText('Glossary')).toBeInTheDocument();
    expect(screen.getByText('Work glossary')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Enforce translation always uses your target spelling, e.g. 선배 → sunbae.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Enforce translation' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Never translate' })).toBeInTheDocument();
  });

  it('writes mutually exclusive flags through the shared LLM settings store', () => {
    renderPanel(false);

    const enforce = screen.getByRole('checkbox', { name: 'Enforce translation' });
    const neverTranslate = screen.getByRole('checkbox', { name: 'Never translate' });

    fireEvent.click(enforce);
    expect(useLlmProvidersStore.getState().llmSettings.glossary).toEqual([
      { source: '선배', target: 'sunbae', never_translate: false, enforce: true },
    ]);
    expect(enforce).toBeChecked();
    expect(neverTranslate).not.toBeChecked();

    fireEvent.click(neverTranslate);
    expect(useLlmProvidersStore.getState().llmSettings.glossary).toEqual([
      { source: '선배', target: 'sunbae', never_translate: true },
    ]);
    expect(neverTranslate).toBeChecked();
    expect(enforce).not.toBeChecked();
  });
});

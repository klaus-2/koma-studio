import { render } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import ChapterOptimizerWorkspaceClassic from './ChapterOptimizerWorkspaceClassic';
import ChapterOptimizerWorkspaceNoir from './noir/ChapterOptimizerWorkspaceNoir';
import { PRESET_RECIPES } from './optimizerRecipe';
import {
  readStoredOptimizerRecipe,
  resolveInitialActiveImageId,
  resolveInitialPreset,
  resolveInitialRecipe,
} from './useChapterOptimizerController';

const props = {
  images: [],
  sourceVariants: [],
  registerDownloads: vi.fn(),
  triggerBlobDownload: vi.fn(),
  setStatusMessage: vi.fn(),
};

beforeAll(() => setDesktopBridgeProvider({ desktop: null }));
afterEach(() => vi.restoreAllMocks());

describe('ChapterOptimizerWorkspace Classic/Noir parity', () => {
  it.each([
    ['classic', ChapterOptimizerWorkspaceClassic],
    ['noir', ChapterOptimizerWorkspaceNoir],
  ])('%s renders an empty optimizer shell', (_skin, Component) => {
    const rendered = render(
      <I18nProvider>
        <Component {...props} />
      </I18nProvider>,
    );
    expect(rendered.container.querySelectorAll('button').length).toBeGreaterThan(0);
    rendered.unmount();
  });

  it('normalizes legacy persisted recipe JSON and degrades safely on malformed or restricted storage', () => {
    const normalized = resolveInitialRecipe(null, JSON.stringify({ preset: 'manga', sharpen: 0.6 }));
    expect(normalized.preset).toBe('web-light');
    expect(normalized.sharpen).toBe(true);
    expect(normalized.sharpenStrength).toBe(0.6);

    expect(resolveInitialRecipe(null, '{not-json')).toEqual(PRESET_RECIPES['web-light']);
    expect(resolveInitialPreset(null, PRESET_RECIPES['web-light'])).toBe(PRESET_RECIPES['web-light'].preset);
    expect(resolveInitialActiveImageId(null, [{ id: 'img-a' }])).toBe('img-a');

    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('restricted', 'SecurityError');
    });
    expect(readStoredOptimizerRecipe()).toBeNull();
  });
});

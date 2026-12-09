import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_RENDER_STYLE } from '@/constants/dashboard.constants';
import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import type { TypographyStyleFolder, TypographyStylePreset } from '@/typography/types';
import { subscribePresetPreview } from '@/typography/presetPreviewSignal';
import { TypographerPresetBrowserClassic } from './TypographerPresetBrowserClassic';
import { TypographerPresetBrowserNoir } from './noir/TypographerPresetBrowserNoir';

beforeAll(() => setDesktopBridgeProvider({ desktop: null }));

const FOLDERS: TypographyStyleFolder[] = [
  { id: 'f-root', name: 'Dialogues', parentId: null, order: 0, createdAt: 1, updatedAt: 1 },
  { id: 'f-child', name: 'Shouts', parentId: 'f-root', order: 1, createdAt: 2, updatedAt: 2 },
];

const PRESETS: TypographyStylePreset[] = [
  {
    id: 'p-1',
    name: 'Whisper',
    description: '',
    folderId: 'f-root',
    style: { ...DEFAULT_RENDER_STYLE },
    defaultShapeKind: 'rounded',
    padding: 8,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 'p-2',
    name: 'Battle Cry',
    description: '',
    folderId: 'f-child',
    style: { ...DEFAULT_RENDER_STYLE },
    defaultShapeKind: 'square',
    padding: 8,
    createdAt: 2,
    updatedAt: 2,
  },
  {
    id: 'p-3',
    name: 'Narration',
    description: '',
    folderId: null,
    style: { ...DEFAULT_RENDER_STYLE },
    defaultShapeKind: 'square',
    padding: 8,
    createdAt: 3,
    updatedAt: 3,
  },
];

function makeProps() {
  return {
    presets: PRESETS,
    folders: FOLDERS,
    selectedPresetId: null,
    availableFonts: ['sans-serif'],
    onSelectPreset: vi.fn(),
    onApplyToSelection: vi.fn(),
    onApplyToImage: vi.fn(),
    hasActiveRegion: true,
    regionsCount: 2,
  };
}

describe('TypographerPresetBrowser Classic/Noir parity', () => {
  it.each([
    ['classic', TypographerPresetBrowserClassic],
    ['noir', TypographerPresetBrowserNoir],
  ])('%s filters presets by search and publishes hover preview via shared controller', (_skin, Component) => {
    const props = makeProps();
    const previews: Array<string | null> = [];
    const unsub = subscribePresetPreview((id) => previews.push(id));

    const rendered = render(
      <I18nProvider>
        <Component {...props} />
      </I18nProvider>,
    );

    const searchInput = screen.getByPlaceholderText(/search/i);
    fireEvent.change(searchInput, { target: { value: 'battle' } });

    const match = screen.getByText('Battle Cry');
    expect(match).toBeTruthy();
    expect(screen.queryByText('Narration')).toBeNull();

    fireEvent.mouseEnter(match);
    fireEvent.mouseLeave(match);
    expect(previews).toContain('p-2');
    expect(previews.at(-1)).toBeNull();

    rendered.unmount();
    unsub();
  });
});

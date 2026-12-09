import { render } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import WatermarkWorkspaceClassic from './WatermarkWorkspaceClassic';
import WatermarkWorkspaceNoir from '../noir/WatermarkWorkspaceNoir';
import { createDefaultWatermarkDraft } from './watermark-core.js';
import { buildWatermarkOutputName } from './useWatermarkWorkspaceController';

const props = {
  images: [],
  outputType: 'png',
  outputQuality: 90,
  processing: false,
  progress: 0,
  setProcessing: vi.fn(),
  setProgress: vi.fn(),
  setStatusMessage: vi.fn(),
  ensureVerifiedEmailOrNotify: vi.fn(() => true),
  registerDownloads: vi.fn(),
  recordProcessedPages: vi.fn(),
  triggerBlobDownload: vi.fn(),
};

beforeAll(() => setDesktopBridgeProvider({ desktop: null }));

describe('WatermarkWorkspace Classic/Noir parity', () => {
  it.each([
    ['classic', WatermarkWorkspaceClassic],
    ['noir', WatermarkWorkspaceNoir],
  ])('%s renders the shared empty state', (_skin, Component) => {
    const rendered = render(
      <I18nProvider>
        <Component {...props} />
      </I18nProvider>,
    );
    expect(rendered.container.querySelectorAll('button').length).toBeGreaterThan(0);
    rendered.unmount();
  });

  it('builds consistent output filenames across MIME types and short format names', () => {
    const draft = { ...createDefaultWatermarkDraft(), baseName: 'scan team!' };
    expect(buildWatermarkOutputName('ch 01.02.png', draft, 'image/jpeg')).toBe('ch-01-02-scan-team.jpg');
    expect(buildWatermarkOutputName('page-01.png', draft, 'jpeg')).toBe('page-01-scan-team.jpg');
    expect(buildWatermarkOutputName('page-01.png', draft, 'image/webp')).toBe('page-01-scan-team.webp');
    expect(buildWatermarkOutputName('page-01.png', draft, 'webp')).toBe('page-01-scan-team.webp');
    expect(buildWatermarkOutputName('page-01.png', { ...draft, baseName: '' }, 'image/png')).toBe('page-01-watermark.png');
  });
});

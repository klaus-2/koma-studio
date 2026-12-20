import { fireEvent, render } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import WatermarkWorkspace from '../watermark/WatermarkWorkspace';
import DewatermarkWorkspaceClassic from './DewatermarkWorkspaceClassic';
import DewatermarkWorkspaceNoir from '../noir/DewatermarkWorkspaceNoir';

const baseProps = {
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

describe('DewatermarkWorkspace Classic/Noir parity', () => {
  it.each([
    ['classic', DewatermarkWorkspaceClassic],
    ['noir', DewatermarkWorkspaceNoir],
  ])('%s renders the empty state and toolbox controls via portal', (_skin, Component) => {
    const host = document.createElement('div');
    host.id = 'test-dw-toolbox-host';
    document.body.appendChild(host);

    const rendered = render(
      <I18nProvider>
        <Component {...baseProps} toolboxHostId="test-dw-toolbox-host" />
      </I18nProvider>,
    );

    expect(host.querySelectorAll('button').length).toBeGreaterThan(0);
    expect(rendered.container.querySelectorAll('button').length).toBeGreaterThan(0);

    rendered.unmount();
    host.remove();
  });

  it('switches between Apply Watermark and Remove Watermark tabs', () => {
    const host = document.createElement('div');
    host.id = 'test-wm-mode-host';
    document.body.appendChild(host);

    const rendered = render(
      <I18nProvider>
        <WatermarkWorkspace {...baseProps} toolboxHostId="test-wm-mode-host" />
      </I18nProvider>,
    );

    const tabs = rendered.getAllByRole('tab');
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');

    if (tabs[1]) {
      fireEvent.click(tabs[1]);
    }
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');

    rendered.unmount();
    host.remove();
  });

  it('keeps the apply workspace mounted while a batch is processing', () => {
    const host = document.createElement('div');
    host.id = 'test-wm-busy-host';
    document.body.appendChild(host);

    const rendered = render(
      <I18nProvider>
        <WatermarkWorkspace {...baseProps} processing toolboxHostId="test-wm-busy-host" />
      </I18nProvider>,
    );

    const tabs = rendered.getAllByRole('tab');
    expect(tabs[1]).toHaveProperty('disabled', true);
    if (tabs[1]) fireEvent.click(tabs[1]);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');

    rendered.unmount();
    host.remove();
  });
});

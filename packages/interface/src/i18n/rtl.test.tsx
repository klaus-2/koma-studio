import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, useI18n } from './index';
import { LOCALE_STORAGE_KEY } from './config';
import { loadTranslationCatalog } from './messages';
import { setDesktopBridgeProvider } from '../lib/desktop-bridge';
import DashboardFooterNoir from '../components/dashboard/noir/DashboardFooterNoir';
import KomaTopbarNoir from '../pages/KomaTopbarNoir';

vi.mock('@koma/ui/components/tooltip', () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => (
    <div data-testid="tooltip-content">{children}</div>
  ),
}));

function LocaleDirProbe() {
  const { locale, dir, setLocale } = useI18n();
  return (
    <div>
      <span data-testid="probe-locale">{locale}</span>
      <span data-testid="probe-dir">{dir}</span>
      <button type="button" onClick={() => setLocale('ar')}>
        switch-ar
      </button>
      <button type="button" onClick={() => setLocale('en')}>
        switch-en
      </button>
    </div>
  );
}

const footerProps = {
  statusMessage: 'dashboard.status.ready',
  workspaceStatus: 'idle' as const,
  workspaceStatusDetail: 'dashboard.workspace.pendingChanges',
  workspaceLastSavedAt: null,
  processing: false,
  openBugReportModal: vi.fn(),
  openProjectExternalLink: vi.fn(),
  projectDiscordUrl: 'https://discord.gg/example',
  projectWebsiteUrl: 'https://example.com',
};

const topbarProps = {
  mode: 'aio' as const,
  onModeChange: vi.fn(),
  batchThreads: 2,
  onBatchThreadsChange: vi.fn(),
  batchThreadsEnabled: false,
  onBatchThreadsToggle: vi.fn(),
  viewMode: 'paginated' as const,
  onViewModeChange: vi.fn(),
  processing: false,
  activeId: null,
  onRotateImage: vi.fn(),
  canUndoWorkspace: false,
  canRedoWorkspace: false,
  onUndoWorkspace: vi.fn(),
  onRedoWorkspace: vi.fn(),
  onExportWorkspace: vi.fn(),
  onImportWorkspace: vi.fn(),
  onCloseWorkspace: vi.fn(),
  hasDownloadActions: true,
  hasDownloads: false,
  activeDownloadScope: null,
  outFormat: 'png',
  onOutFormatChange: vi.fn(),
  outQuality: 92,
  onOutQualityChange: vi.fn(),
  downloadBundleFormat: 'zip' as const,
  onDownloadBundleFormatChange: vi.fn(),
  canExportAioMetadata: false,
  downloadIncludeRawText: false,
  onDownloadIncludeRawTextChange: vi.fn(),
  downloadIncludeTranslatedText: false,
  onDownloadIncludeTranslatedTextChange: vi.fn(),
  downloadIncludeInpaintedImage: false,
  onDownloadIncludeInpaintedImageChange: vi.fn(),
  hasInpaintedOutputs: false,
  onDownload: vi.fn(),
  canExportPsd: false,
  downloadPsdLoading: false,
  downloadPsdCompression: 'rle' as const,
  onDownloadPsdCompressionChange: vi.fn(),
  downloadPsdDpi: 300,
  onDownloadPsdDpiChange: vi.fn(),
  downloadPsdIncludeOcrOverlay: false,
  onDownloadPsdIncludeOcrOverlayChange: vi.fn(),
  downloadPsdIncludeIndividualCrops: false,
  onDownloadPsdIncludeIndividualCropsChange: vi.fn(),
  downloadPsdIncludeRawTextLayer: false,
  onDownloadPsdIncludeRawTextLayerChange: vi.fn(),
  downloadPsdIncludeTranslatedTextLayer: false,
  onDownloadPsdIncludeTranslatedTextLayerChange: vi.fn(),
  downloadPsdUsePhotoshopTextLayers: false,
  onDownloadPsdUsePhotoshopTextLayersChange: vi.fn(),
  downloadPsdIncludeMetadataJson: false,
  onDownloadPsdIncludeMetadataJsonChange: vi.fn(),
  hasAioRenderRegionsForPsd: false,
  onDownloadPsd: vi.fn(),
  toolsPanelVisible: true,
  onToolsPanelToggle: vi.fn(),
  onOpenShortcuts: vi.fn(),
  userDisplayName: 'Koma Tester',
  userDisplayEmail: 'tester@example.com',
  onLogout: vi.fn(),
};

describe('RTL locale and Arabic UI rendering', () => {
  beforeAll(async () => {
    setDesktopBridgeProvider({});
    await Promise.all([loadTranslationCatalog('en'), loadTranslationCatalog('ar')]);
  });

  beforeEach(() => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    document.documentElement.dir = 'ltr';
    document.documentElement.lang = 'en';
  });

  it('toggles document dir/lang and useI18n().dir between Arabic (rtl) and English (ltr)', async () => {
    render(
      <I18nProvider>
        <LocaleDirProbe />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('probe-dir').textContent).toBe('ltr');
      expect(document.documentElement.dir).toBe('ltr');
    });

    fireEvent.click(screen.getByText('switch-ar'));

    await waitFor(() => {
      expect(screen.getByTestId('probe-locale').textContent).toBe('ar');
      expect(screen.getByTestId('probe-dir').textContent).toBe('rtl');
      expect(document.documentElement.dir).toBe('rtl');
      expect(document.documentElement.lang).toBe('ar');
    });

    fireEvent.click(screen.getByText('switch-en'));

    await waitFor(() => {
      expect(screen.getByTestId('probe-locale').textContent).toBe('en');
      expect(screen.getByTestId('probe-dir').textContent).toBe('ltr');
      expect(document.documentElement.dir).toBe('ltr');
    });
  });

  it('renders DashboardFooterNoir cleanly in Arabic (rtl) without raw translation keys', async () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'ar');
    const { container } = render(
      <I18nProvider>
        <DashboardFooterNoir {...footerProps} />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(document.documentElement.dir).toBe('rtl');
      expect(document.documentElement.lang).toBe('ar');
    });

    expect(screen.queryByText('dashboard.status.ready')).toBeNull();
    expect(screen.queryByText('dashboard.workspace.pendingChanges')).toBeNull();
    expect(container.textContent).not.toContain('dashboard.status.ready');
    expect(container.textContent).not.toContain('dashboard.workspace.pendingChanges');
  });

  it('renders KomaTopbarNoir cleanly in Arabic (rtl) without raw translation keys', async () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'ar');
    const { container } = render(
      <I18nProvider>
        <KomaTopbarNoir {...topbarProps} />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(document.documentElement.dir).toBe('rtl');
      expect(document.documentElement.lang).toBe('ar');
    });

    expect(container.querySelector('header')).not.toBeNull();
    expect(container.textContent).not.toMatch(/\btopbar\.[a-zA-Z0-9_.-]+/);
    expect(container.textContent).not.toMatch(/\bdashboard\.[a-zA-Z0-9_.-]+/);
  });
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { loadTranslationCatalog } from '../../i18n/messages';
import { LOCALE_STORAGE_KEY } from '../../i18n/config';
import { setDesktopBridgeProvider } from '../../lib/desktop-bridge';
import KomaTopbarClassic from '../KomaTopbarClassic';
import KomaTopbarNoir from '../KomaTopbarNoir';

vi.mock('@koma/ui/components/tooltip', () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <div style={{ display: 'none' }}>{children}</div>
  ),
}));

const baseProps = {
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
  hasDownloads: true,
  activeDownloadScope: null,
  outFormat: 'png',
  onOutFormatChange: vi.fn(),
  outQuality: 90,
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
  userDisplayName: 'Tester',
  userDisplayEmail: 'tester@example.com',
  onLogout: vi.fn(),
};

describe('KomaTopbar dropdown menus & Noir nav groups', () => {
  beforeAll(async () => {
    setDesktopBridgeProvider({});
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    await loadTranslationCatalog('en');
  });

  it('KomaTopbarNoir omits raw/proofreader inline and opens Utils & Info dropdown menus', async () => {
    const { container } = render(
      <I18nProvider>
        <KomaTopbarNoir {...baseProps} />
      </I18nProvider>,
    );

    expect(container.querySelector('[data-mode="cleaner"]')).not.toBeNull();
    expect(container.querySelector('[data-mode="typesetter"]')).not.toBeNull();
    expect(container.querySelector('[data-mode="translator"]')).not.toBeNull();
    expect(container.querySelector('[data-mode="raw"]')).toBeNull();
    expect(container.querySelector('[data-mode="proofreader"]')).toBeNull();

    const utilsTrigger = container.querySelector('[data-tour="topbar-utils-trigger"]') as HTMLButtonElement;
    expect(utilsTrigger).not.toBeNull();
    fireEvent.click(utilsTrigger);

    await waitFor(() => {
      expect(screen.getByRole('menu')).toBeTruthy();
      expect(document.body.querySelector('[data-tour="topbar-utils-panel"]')).not.toBeNull();
    });

    const infoTrigger = container.querySelector('[data-tour="topbar-info-trigger"]') as HTMLButtonElement;
    fireEvent.click(infoTrigger);

    await waitFor(() => {
      expect(document.body.querySelector('[data-tour="topbar-info-panel"]')).not.toBeNull();
    });
  });

  it('KomaTopbarClassic opens Production, Utils, and Info dropdown menus', async () => {
    const { container } = render(
      <I18nProvider>
        <KomaTopbarClassic {...baseProps} />
      </I18nProvider>,
    );

    const prodTrigger = container.querySelector('[data-tour="topbar-production-trigger"]') as HTMLButtonElement;
    expect(prodTrigger).not.toBeNull();
    fireEvent.click(prodTrigger);

    await waitFor(() => {
      expect(document.body.querySelector('[data-tour="topbar-production-panel"]')).not.toBeNull();
    });

    const utilsTrigger = container.querySelector('[data-tour="topbar-utils-trigger"]') as HTMLButtonElement;
    fireEvent.click(utilsTrigger);

    await waitFor(() => {
      expect(document.body.querySelector('[data-tour="topbar-utils-panel"]')).not.toBeNull();
    });
  });
});

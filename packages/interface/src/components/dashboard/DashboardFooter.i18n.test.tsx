import { render, screen, waitFor } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { loadTranslationCatalog } from '../../i18n/messages';
import { LOCALE_STORAGE_KEY } from '../../i18n/config';
import { setDesktopBridgeProvider } from '../../lib/desktop-bridge';
import DashboardFooterClassic from './DashboardFooterClassic';
import DashboardFooterNoir from './noir/DashboardFooterNoir';

vi.mock('@koma/ui/components/tooltip', () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="tooltip-content">{children}</div>
  ),
}));

const baseProps = {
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

describe('DashboardFooter i18n normalization', () => {
  beforeAll(async () => {
    setDesktopBridgeProvider({});
    await Promise.all([
      loadTranslationCatalog('en'),
      loadTranslationCatalog('pt'),
      loadTranslationCatalog('pt-br'),
    ]);
  });

  it('translates raw workspaceStatusDetail and statusMessage in Classic (pt-br)', async () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'pt-br');
    render(
      <I18nProvider>
        <DashboardFooterClassic {...baseProps} />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Workspace com alterações pendentes.')).toBeTruthy();
      expect(screen.getByText('Pronto para processar imagens.')).toBeTruthy();
    });
    expect(screen.queryByText('dashboard.workspace.pendingChanges')).toBeNull();
    expect(screen.queryByText('dashboard.status.ready')).toBeNull();
  });

  it('translates raw workspaceStatusDetail and statusMessage in Noir (en)', async () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en');
    render(
      <I18nProvider>
        <DashboardFooterNoir {...baseProps} />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Workspace has pending changes.')).toBeTruthy();
      expect(screen.getByText('Ready to process images.')).toBeTruthy();
    });
    expect(screen.queryByText('dashboard.workspace.pendingChanges')).toBeNull();
    expect(screen.queryByText('dashboard.status.ready')).toBeNull();
  });
});

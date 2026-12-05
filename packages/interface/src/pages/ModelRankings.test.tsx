import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useThemeStore } from '@koma/ui/stores/theme-store';

vi.mock('../hooks/useAuth', () => ({
  useAuth: () => ({
    user: null,
    getAuthToken: vi.fn(async () => null),
    refreshSession: vi.fn(async () => null),
    sendVerificationEmail: vi.fn(async () => undefined),
  }),
}));

vi.mock('../i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: 'en',
  }),
}));

vi.mock('../query/modelReviews', () => ({
  useModelReviewsLeaderboardQuery: () => ({
    data: {
      leaderboard: [],
      reviewedModelIds: [],
      viewerReviewedModelIds: [],
      globalStats: {
        reviewedModelCount: 3,
        totalReviewCount: 12,
        bestOverallModelId: null,
        bestCostBenefitModelId: null,
      },
    },
    isLoading: false,
    isFetching: false,
    error: null,
  }),
  useModelReviewDetailQuery: () => ({
    data: null,
    isLoading: false,
    isFetching: false,
    error: null,
  }),
  useModelReviewMutations: () => ({
    upsertReviewMutation: { isPending: false, mutateAsync: vi.fn() },
    deleteReviewMutation: { isPending: false, mutateAsync: vi.fn() },
    refreshCurrentModel: vi.fn(async () => undefined),
  }),
}));

import { ModelRankingsPage } from './ModelRankings';

describe('ModelRankingsPage skin parity', () => {
  beforeEach(() => {
    useThemeStore.setState({ family: 'classic' });
  });

  afterEach(() => {
    useThemeStore.setState({ family: 'classic' });
  });

  it.each([
    ['classic', false],
    ['noir', true],
  ] as const)(
    'renders cleanly in %s family with expected shell class',
    (family, expectNoirClass) => {
      useThemeStore.setState({ family });
      const onBackDashboard = vi.fn();

      const { container, unmount } = render(
        <ModelRankingsPage onBackDashboard={onBackDashboard} />,
      );

      const root = container.querySelector<HTMLDivElement>('.koma-rank-page');
      expect(root).not.toBeNull();
      expect(root?.classList.contains('koma-noir')).toBe(expectNoirClass);
      expect(screen.getByText('ranking.hero.title')).toBeTruthy();

      const backButton =
        container.querySelector<HTMLButtonElement>('.koma-rank-back');
      expect(backButton).not.toBeNull();
      if (backButton) {
        fireEvent.click(backButton);
      }
      expect(onBackDashboard).toHaveBeenCalledTimes(1);

      unmount();
    },
  );
});

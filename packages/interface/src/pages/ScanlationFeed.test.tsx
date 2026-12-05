import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useThemeStore } from '@koma/ui/stores/theme-store';

vi.mock('../hooks/useAuth', () => ({
  useAuth: () => ({
    user: null,
    getAuthToken: vi.fn(async () => null),
    refreshSession: vi.fn(async () => null),
  }),
}));

vi.mock('../i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: 'en',
  }),
}));

vi.mock('../query/scanlationFeed', () => ({
  useScanlationFeedQuery: () => ({
    data: {
      profile: null,
      posts: [],
      sentApplications: [],
      receivedApplications: [],
      reports: [],
      bans: [],
    },
    isLoading: false,
    isFetching: false,
    error: null,
  }),
  useScanlationFeedMutations: () => ({
    saveProfileMutation: { isPending: false, mutateAsync: vi.fn() },
    createPostMutation: { isPending: false, mutateAsync: vi.fn() },
    applyToPostMutation: { isPending: false, mutateAsync: vi.fn() },
    createReportMutation: { isPending: false, mutateAsync: vi.fn() },
    updateModerationPostMutation: { isPending: false, mutateAsync: vi.fn() },
    updateModerationReportMutation: { isPending: false, mutateAsync: vi.fn() },
    createBanMutation: { isPending: false, mutateAsync: vi.fn() },
  }),
}));

import { ScanlationFeedPage } from './ScanlationFeed';

describe('ScanlationFeedPage skin parity', () => {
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
        <ScanlationFeedPage onBackDashboard={onBackDashboard} />,
      );

      const root = container.querySelector<HTMLDivElement>('.koma-feed');
      expect(root).not.toBeNull();
      expect(root?.classList.contains('koma-noir')).toBe(expectNoirClass);

      unmount();
    },
  );
});

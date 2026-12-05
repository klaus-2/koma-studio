import { useCallback, useState } from 'react';

import type { useI18n } from '../../i18n';
import type { FeedPost, FeedReport } from '../../services/scanlationFeed';
import type { useScanlationFeedMutations } from '../../query/scanlationFeed';
import type { FeedTab } from './ScanlationFeed.types';

type TranslateFn = ReturnType<typeof useI18n>['t'];
type FeedMutations = ReturnType<typeof useScanlationFeedMutations>;

interface UseScanlationFeedModerationArgs {
  t: TranslateFn;
  setTab: (tab: FeedTab) => void;
  setFeedback: (message: string | null) => void;
  setError: (message: string | null) => void;
  updateModerationPostMutation: FeedMutations['updateModerationPostMutation'];
  updateModerationReportMutation: FeedMutations['updateModerationReportMutation'];
  createBanMutation: FeedMutations['createBanMutation'];
}

export function useScanlationFeedModeration({
  t,
  setTab,
  setFeedback,
  setError,
  updateModerationPostMutation,
  updateModerationReportMutation,
  createBanMutation,
}: UseScanlationFeedModerationArgs) {
  const [banTargetUserId, setBanTargetUserId] = useState('');
  const [banReason, setBanReason] = useState('');
  const [banScope, setBanScope] = useState<
    'account_only' | 'account_hwid' | 'account_hwid_mac_ip'
  >('account_hwid_mac_ip');

  const handleModerationPost = useCallback(
    async (post: FeedPost, status: FeedPost['moderationStatus']) => {
      try {
        await updateModerationPostMutation.mutateAsync({
          id: post.id,
          moderationStatus: status,
        });
        setFeedback(t('feed.feedback.postStatusUpdated', { status }));
      } catch (e) {
        setError(e instanceof Error ? e.message : t('feed.error.moderatePostFailed'));
      }
    },
    [setError, setFeedback, t, updateModerationPostMutation],
  );

  const handleResolveReport = useCallback(
    async (report: FeedReport, status: FeedReport['status']) => {
      try {
        await updateModerationReportMutation.mutateAsync({
          id: report.id,
          status,
          resolutionNotes:
            status === 'resolved'
              ? t('feed.moderation.notes.resolved')
              : t('feed.moderation.notes.dismissed'),
        });
        setFeedback(t('feed.feedback.reportUpdated'));
      } catch (e) {
        setError(e instanceof Error ? e.message : t('feed.error.moderateReportFailed'));
      }
    },
    [setError, setFeedback, t, updateModerationReportMutation],
  );

  const handleStartBanFromPost = useCallback(
    (post: FeedPost) => {
      setBanTargetUserId(post.author.id);
      setBanReason(t('feed.moderation.banReasonPost', { title: post.title }));
      setTab('moderation');
    },
    [setTab, t],
  );

  const handleCreateBan = useCallback(async () => {
    try {
      await createBanMutation.mutateAsync({
        targetUserId: banTargetUserId,
        scope: banScope,
        reason: banReason,
      });
      setFeedback(t('feed.feedback.banApplied'));
      setBanReason('');
      setBanTargetUserId('');
    } catch (e) {
      setError(e instanceof Error ? e.message : t('feed.error.banFailed'));
    }
  }, [banReason, banScope, banTargetUserId, createBanMutation, setError, setFeedback, t]);

  return {
    banTargetUserId,
    setBanTargetUserId,
    banReason,
    setBanReason,
    banScope,
    setBanScope,
    handleModerationPost,
    handleResolveReport,
    handleStartBanFromPost,
    handleCreateBan,
  };
}

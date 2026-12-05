import {
  type ChangeEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useReducedMotion } from 'framer-motion';

import { useAuth } from '../../hooks/useAuth';
import { useI18n } from '../../i18n';
import {
  createScanlationFeedClient,
  type FeedApplication,
  type FeedBan,
  type FeedPost,
  type FeedReport,
} from '../../services/scanlationFeed';
import {
  useScanlationFeedMutations,
  useScanlationFeedQuery,
} from '../../query/scanlationFeed';
import { validateDiscordWebhookUrl } from '../../services/discordWebhook';
import type { FeedTab } from './ScanlationFeed.types';
import { useScanlationFeedOptions } from './scanlationFeedOptions';
import { buildApplyPayload, buildCreatePostPayload } from './scanlationFeedPayloads';
import { useScanlationFeedForms } from './useScanlationFeedForms';
import { useScanlationFeedModeration } from './useScanlationFeedModeration';

const EMPTY_FEED_POSTS: FeedPost[] = [];
const EMPTY_FEED_APPLICATIONS: FeedApplication[] = [];
const EMPTY_FEED_REPORTS: FeedReport[] = [];
const EMPTY_FEED_BANS: FeedBan[] = [];

const isAdminRole = (role: string | undefined): boolean =>
  role === 'admin' || role === 'owner';

export function useScanlationFeedController() {
  const { t, locale } = useI18n();
  const prefersReducedMotion = useReducedMotion();
  const { user, getAuthToken, refreshSession } = useAuth();
  const canModerate = isAdminRole(user?.appRole);

  const client = useMemo(
    () => createScanlationFeedClient({ getAuthToken, refreshSession }),
    [getAuthToken, refreshSession],
  );

  const options = useScanlationFeedOptions(t, locale, canModerate);

  const [tab, setTab] = useState<FeedTab>('recruitment');
  const previousReceivedCountRef = useRef(0);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [composerOpen, setComposerOpen] = useState(false);
  const [reportingPost, setReportingPost] = useState<FeedPost | null>(null);
  const [applyingPost, setApplyingPost] = useState<FeedPost | null>(null);

  const [profileWebhook, setProfileWebhook] = useState('');
  const [profileWebhookEnabled, setProfileWebhookEnabled] = useState(false);
  const [rulesAccepted, setRulesAccepted] = useState(false);

  const forms = useScanlationFeedForms({
    t,
    contactPlatformMeta: options.contactPlatformMeta,
    recruitmentRoleByValue: options.recruitmentRoleByValue,
    setError,
  });

  const feedDataQuery = useScanlationFeedQuery(
    client,
    user?.id ?? 'anonymous',
    tab,
    canModerate,
  );
  const {
    saveProfileMutation,
    createPostMutation,
    applyToPostMutation,
    createReportMutation,
    updateModerationPostMutation,
    updateModerationReportMutation,
    createBanMutation,
  } = useScanlationFeedMutations(client, tab, canModerate, {
    id: user?.id,
    name: user?.name,
    email: user?.email,
  });

  const loading = feedDataQuery.isLoading || feedDataQuery.isFetching;
  const profile = feedDataQuery.data?.profile ?? null;
  const posts = feedDataQuery.data?.posts ?? EMPTY_FEED_POSTS;
  const sentApplications =
    feedDataQuery.data?.sentApplications ?? EMPTY_FEED_APPLICATIONS;
  const receivedApplications =
    feedDataQuery.data?.receivedApplications ?? EMPTY_FEED_APPLICATIONS;
  const reports = feedDataQuery.data?.reports ?? EMPTY_FEED_REPORTS;
  const bans = feedDataQuery.data?.bans ?? EMPTY_FEED_BANS;

  useEffect(() => {
    if (tab === 'moderation' && !canModerate) setTab('recruitment');
  }, [canModerate, tab]);

  useEffect(() => {
    if (!feedDataQuery.error) {
      setError(null);
      return;
    }
    setError(
      feedDataQuery.error instanceof Error
        ? feedDataQuery.error.message
        : t('feed.error.loadFailed'),
    );
  }, [feedDataQuery.error, t]);

  useEffect(() => {
    if (!profile) return;
    setRulesAccepted(Boolean(profile.rulesAcceptedAt));
    setProfileWebhookEnabled(profile.authorNotificationWebhookEnabled);
    setProfileWebhook(profile.authorNotificationWebhookUrl ?? '');
  }, [profile]);

  useEffect(() => {
    const previousCount = previousReceivedCountRef.current;
    if (receivedApplications.length > previousCount && previousCount > 0) {
      setFeedback(t('feed.feedback.newApplication'));
    }
    previousReceivedCountRef.current = receivedApplications.length;
  }, [receivedApplications.length, t]);

  const visiblePosts = useMemo(
    () =>
      posts.filter((post) =>
        tab === 'recruitment'
          ? post.type === 'recruitment'
          : tab === 'showcase'
            ? post.type === 'showcase'
            : true,
      ),
    [posts, tab],
  );

  const formattedVisiblePostDates = useMemo(
    () =>
      new Map(
        visiblePosts.map((post) => [
          post.id,
          options.postDateFormatter.format(new Date(post.createdAt)),
        ]),
      ),
    [options.postDateFormatter, visiblePosts],
  );

  const handleSaveProfile = useCallback(async () => {
    try {
      if (profileWebhookEnabled && profileWebhook.trim()) {
        const v = validateDiscordWebhookUrl(profileWebhook.trim());
        if (!v.valid) {
          setError(v.error);
          return;
        }
      }
      await saveProfileMutation.mutateAsync({
        rulesAccepted,
        authorNotificationWebhookEnabled: profileWebhookEnabled,
        authorNotificationWebhookUrl: profileWebhook.trim() || undefined,
      });
      setFeedback(t('feed.feedback.profileUpdated'));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('feed.error.saveProfileFailed'));
    }
  }, [profileWebhook, profileWebhookEnabled, rulesAccepted, saveProfileMutation, t]);

  const handleCreatePost = useCallback(async () => {
    try {
      const payload = buildCreatePostPayload({
        tab,
        recruitmentForm: forms.recruitmentForm,
        showcaseForm: forms.showcaseForm,
        mediaItems: forms.mediaItems,
        contactPlatformMeta: options.contactPlatformMeta,
        buildSocialContactEntry: options.buildSocialContactEntry,
      });
      await createPostMutation.mutateAsync(payload);
      setFeedback(
        tab === 'recruitment'
          ? t('feed.feedback.postPublishedRecruit')
          : t('feed.feedback.postPublishedShowcase'),
      );
      setComposerOpen(false);
      forms.resetComposerForms();
    } catch (e) {
      setError(e instanceof Error ? e.message : t('feed.error.publishFailed'));
    }
  }, [createPostMutation, forms, options, t, tab]);

  const handleApply = useCallback(async () => {
    if (!applyingPost) return;
    try {
      await applyToPostMutation.mutateAsync({
        postId: applyingPost.id,
        payload: buildApplyPayload(forms.applicationForm),
      });
      setApplyingPost(null);
      forms.resetApplicationForm();
      setFeedback(t('feed.feedback.applicationSent'));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('feed.error.applyFailed'));
    }
  }, [applyingPost, applyToPostMutation, forms, t]);

  const handleReport = useCallback(async () => {
    if (!reportingPost) return;
    try {
      await createReportMutation.mutateAsync({
        postId: reportingPost.id,
        reasonCode: forms.reportForm.reasonCode,
        details: forms.reportForm.details,
      });
      setReportingPost(null);
      forms.resetReportForm();
      setFeedback(t('feed.feedback.reportSent'));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('feed.error.reportFailed'));
    }
  }, [createReportMutation, forms, reportingPost, t]);

  const moderation = useScanlationFeedModeration({
    t,
    setTab,
    setFeedback,
    setError,
    updateModerationPostMutation,
    updateModerationReportMutation,
    createBanMutation,
  });

  const handleRulesAcceptedChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => setRulesAccepted(event.target.checked),
    [],
  );
  const handleProfileWebhookEnabledChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => setProfileWebhookEnabled(event.target.checked),
    [],
  );
  const handleProfileWebhookChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => setProfileWebhook(event.target.value),
    [],
  );
  const openComposer = useCallback(() => setComposerOpen(true), []);

  const composerTypeLabel =
    tab === 'recruitment' ? t('feed.composer.typeRecruit') : t('feed.composer.typeShowcase');

  return {
    ...options,
    ...forms,
    ...moderation,
    currentUserId: user?.id,
    prefersReducedMotion: Boolean(prefersReducedMotion),
    canModerate,
    tab,
    setTab,
    feedback,
    error,
    loading,
    profile,
    rulesAccepted,
    profileWebhookEnabled,
    profileWebhook,
    visiblePosts,
    formattedVisiblePostDates,
    sentApplications,
    receivedApplications,
    reports,
    bans,
    composerOpen,
    setComposerOpen,
    reportingPost,
    setReportingPost,
    applyingPost,
    setApplyingPost,
    applyPending: applyToPostMutation.isPending,
    reportPending: createReportMutation.isPending,
    composerTypeLabel,
    openComposer,
    handleSaveProfile,
    handleCreatePost,
    handleApply,
    handleReport,
    handleRulesAcceptedChange,
    handleProfileWebhookEnabledChange,
    handleProfileWebhookChange,
  };
}

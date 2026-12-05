import { useCallback, useMemo } from 'react';
import {
  AtSign,
  Camera,
  Globe,
  Mail,
  MessageCircle,
  Send,
} from 'lucide-react';

import type { useI18n } from '../../i18n';
import type { FeedContactEntry } from '../../services/scanlationFeed';
import type {
  ApplicationFormState,
  ContactPlatformKey,
  ContactPlatformMeta,
  ModerationBanScopeOption,
  RecruitmentFormState,
  RecruitmentRoleOption,
  RecruitmentRoleValue,
  ReportFormState,
  ShowcaseFormState,
  SocialPlatformOption,
} from './ScanlationFeed.types';

type TranslateFn = ReturnType<typeof useI18n>['t'];

export const createInitialRecruitmentForm = (): RecruitmentFormState => ({
  title: '',
  summary: '',
  body: '',
  scanlationName: '',
  workTitle: '',
  experience: '',
  paidWork: false,
  socialLinks: [],
  showSocialInput: false,
  pendingSocialPlatform: 'discord',
  pendingSocialValue: '',
  socialError: '',
  candidateRequirements: {
    portfolio: false,
    experience: true,
    availability: true,
    contact: true,
    availabilityHoursPerWeek: '',
    availabilityDays: [],
    availabilityDescription: '',
  },
  roleOpenings: [],
  pendingRole: 'RAW',
  pendingCompensationAmount: '',
  showRoleInput: false,
  roleError: '',
});

export const createInitialShowcaseForm = (): ShowcaseFormState => ({
  title: '',
  summary: '',
  body: '',
  scanlationName: '',
  workTitle: '',
  chapterLabel: '',
  description: '',
  genres: '',
});

export const createInitialApplicationForm = (): ApplicationFormState => ({
  message: '',
  experience: '',
  availabilityHoursPerWeek: '',
  availabilityDays: [],
  availabilityDescription: '',
  preferredContactType: 'discord',
  preferredContactValue: '',
  portfolioLinks: '',
});

export const createInitialReportForm = (): ReportFormState => ({
  reasonCode: 'malicious_link',
  details: '',
});

export function useScanlationFeedOptions(
  t: TranslateFn,
  locale: string,
  canModerate: boolean,
) {
  const recruitmentRoles = useMemo<readonly RecruitmentRoleOption[]>(() => [
    { value: 'RAW', label: t('feed.roles.raw'), shortName: null, cssKey: 'raw' },
    { value: 'CL', label: t('feed.roles.cl'), shortName: 'CL', cssKey: 'cl' },
    { value: 'RD', label: t('feed.roles.rd'), shortName: 'RD', cssKey: 'rd' },
    { value: 'TL', label: t('feed.roles.tl'), shortName: 'TL', cssKey: 'tl' },
    { value: 'PR', label: t('feed.roles.pr'), shortName: 'PR', cssKey: 'pr' },
    { value: 'TS', label: t('feed.roles.ts'), shortName: 'TS', cssKey: 'ts' },
    { value: 'QC', label: t('feed.roles.qc'), shortName: 'QC', cssKey: 'qc' },
  ], [t]);

  const contactPlatformMeta = useMemo<ContactPlatformMeta>(() => ({
    discord: {
      label: t('feed.contact.discord'),
      placeholder: t('feed.contact.placeholder.discord'),
      icon: MessageCircle,
      mode: 'text',
    },
    twitter_x: {
      label: t('feed.contact.twitter_x'),
      placeholder: t('feed.contact.placeholder.twitter_x'),
      icon: AtSign,
      mode: 'username_or_url',
    },
    telegram: {
      label: t('feed.contact.telegram'),
      placeholder: t('feed.contact.placeholder.telegram'),
      icon: Send,
      mode: 'text',
    },
    email: {
      label: t('feed.contact.email'),
      placeholder: t('feed.contact.placeholder.email'),
      icon: Mail,
      mode: 'email',
    },
    whatsapp: {
      label: t('feed.contact.whatsapp'),
      placeholder: t('feed.contact.placeholder.whatsapp'),
      icon: MessageCircle,
      mode: 'text',
    },
    instagram: {
      label: t('feed.contact.instagram'),
      placeholder: t('feed.contact.placeholder.instagram'),
      icon: Camera,
      mode: 'username_or_url',
    },
  }), [t]);

  const socialPlatforms = useMemo<readonly SocialPlatformOption[]>(() => [
    {
      value: 'discord',
      label: t('feed.contact.discord'),
      icon: MessageCircle,
      cssKey: 'discord',
      type: 'url' as const,
    },
    {
      value: 'twitter_x',
      label: t('feed.contact.twitter_x'),
      icon: Globe,
      cssKey: 'twitter_x',
      type: 'username' as const,
    },
    {
      value: 'telegram',
      label: t('feed.contact.telegram'),
      icon: Send,
      cssKey: 'telegram',
      type: 'url' as const,
    },
    {
      value: 'email',
      label: t('feed.contact.email'),
      icon: Mail,
      cssKey: 'email',
      type: 'url' as const,
    },
    {
      value: 'whatsapp',
      label: t('feed.contact.whatsapp'),
      icon: MessageCircle,
      cssKey: 'whatsapp',
      type: 'url' as const,
    },
    {
      value: 'instagram',
      label: t('feed.contact.instagram'),
      icon: Camera,
      cssKey: 'instagram',
      type: 'username' as const,
    },
  ], [t]);

  const weekDayOptions = useMemo<readonly string[]>(() => [
    t('feed.weekdays.seg'),
    t('feed.weekdays.ter'),
    t('feed.weekdays.qua'),
    t('feed.weekdays.qui'),
    t('feed.weekdays.sex'),
    t('feed.weekdays.sab'),
    t('feed.weekdays.dom'),
  ], [t]);

  const reportReasons = useMemo(() => [
    { key: 'malicious_link', label: t('feed.report.reasons.malicious_link') },
    { key: 'spam', label: t('feed.report.reasons.spam') },
    { key: 'impersonation', label: t('feed.report.reasons.impersonation') },
    { key: 'harassment', label: t('feed.report.reasons.harassment') },
    { key: 'copyright', label: t('feed.report.reasons.copyright') },
    { key: 'other', label: t('feed.report.reasons.other') },
  ] as const, [t]);

  const buildSocialContactEntry = useCallback((
    platform: ContactPlatformKey,
    rawValue: string,
  ): FeedContactEntry => {
    const trimmed = rawValue.trim();
    const meta = contactPlatformMeta[platform];
    const plain = trimmed.replace(/^@/, '');
    if (platform === 'email') {
      return {
        type: platform,
        value: trimmed,
        url: trimmed.includes('@') ? `mailto:${trimmed}` : null,
      };
    }
    if (
      meta.mode === 'username_or_url' &&
      !/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)
    ) {
      const base =
        platform === 'twitter_x' ? 'https://x.com/' : 'https://instagram.com/';
      return { type: platform, value: plain, url: `${base}${plain}` };
    }
    return { type: platform, value: trimmed, url: null };
  }, [contactPlatformMeta]);

  const postDateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(
        locale === 'pt-br' ? 'pt-BR' : locale === 'zh-tw' ? 'zh-TW' : locale,
        {
          dateStyle: 'short',
          timeStyle: 'short',
        },
      ),
    [locale],
  );

  const recruitmentRoleByValue = useMemo(
    () =>
      new Map<RecruitmentRoleValue, RecruitmentRoleOption>(
        recruitmentRoles.map((role) => [role.value, role]),
      ),
    [recruitmentRoles],
  );

  const socialPlatformByValue = useMemo(
    () =>
      new Map<ContactPlatformKey, SocialPlatformOption>(
        socialPlatforms.map((platform) => [platform.value, platform]),
      ),
    [socialPlatforms],
  );

  const moderationBanScopes = useMemo<readonly ModerationBanScopeOption[]>(
    () => [
      { key: 'account_only', label: t('common.account') },
      { key: 'account_hwid', label: t('feed.moderation.scope.accountHwid') },
      { key: 'account_hwid_mac_ip', label: t('feed.moderation.scope.full') },
    ],
    [t],
  );

  const heroTitle = useMemo(
    () =>
      canModerate
        ? t('feed.hero.title')
        : `${t('feed.tab.recruitment')} & ${t('feed.tab.showcase')}`,
    [canModerate, t],
  );

  return {
    recruitmentRoles,
    contactPlatformMeta,
    socialPlatforms,
    weekDayOptions,
    reportReasons,
    buildSocialContactEntry,
    postDateFormatter,
    recruitmentRoleByValue,
    socialPlatformByValue,
    moderationBanScopes,
    heroTitle,
  };
}

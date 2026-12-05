import { useCallback, useState } from 'react';

import type { useI18n } from '../../i18n';
import type { FeedPostMediaItem } from '../../services/scanlationFeed';
import { preprocessImgurImageFile, uploadImgurImages } from '../../services/imgur';
import type {
  ApplicationFormState,
  ContactPlatformMeta,
  RecruitmentFormState,
  RecruitmentRoleOption,
  RecruitmentRoleValue,
  ReportFormState,
  ShowcaseFormState,
} from './ScanlationFeed.types';
import {
  createInitialApplicationForm,
  createInitialRecruitmentForm,
  createInitialReportForm,
  createInitialShowcaseForm,
} from './scanlationFeedOptions';

type TranslateFn = ReturnType<typeof useI18n>['t'];

interface UseScanlationFeedFormsArgs {
  t: TranslateFn;
  contactPlatformMeta: ContactPlatformMeta;
  recruitmentRoleByValue: ReadonlyMap<RecruitmentRoleValue, RecruitmentRoleOption>;
  setError: (message: string | null) => void;
}

export function useScanlationFeedForms({
  t,
  contactPlatformMeta,
  recruitmentRoleByValue,
  setError,
}: UseScanlationFeedFormsArgs) {
  const [mediaItems, setMediaItems] = useState<FeedPostMediaItem[]>([]);
  const [uploading, setUploading] = useState(false);

  const [recruitmentForm, setRecruitmentForm] = useState<RecruitmentFormState>(
    createInitialRecruitmentForm,
  );
  const [showcaseForm, setShowcaseForm] = useState<ShowcaseFormState>(
    createInitialShowcaseForm,
  );
  const [applicationForm, setApplicationForm] = useState<ApplicationFormState>(
    createInitialApplicationForm,
  );
  const [reportForm, setReportForm] = useState<ReportFormState>(
    createInitialReportForm,
  );

  const handleUploadMedia = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      const items = await Promise.all(
        Array.from(files).map((f) => preprocessImgurImageFile(f)),
      );
      const result = await uploadImgurImages({ items });
      setMediaItems((c) => [...c, ...result.items]);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('imgur.error.uploadFailed'));
    } finally {
      setUploading(false);
    }
  }, [setError, t]);

  const toggleCandidateRequirement = useCallback(
    (k: 'portfolio' | 'experience' | 'availability' | 'contact') => {
      setRecruitmentForm((c) => ({
        ...c,
        candidateRequirements: {
          ...c.candidateRequirements,
          [k]: !c.candidateRequirements[k],
        },
      }));
    },
    [],
  );

  const toggleRequirementAvailabilityDay = useCallback((day: string) => {
    setRecruitmentForm((c) => ({
      ...c,
      candidateRequirements: {
        ...c.candidateRequirements,
        availabilityDays: c.candidateRequirements.availabilityDays.includes(day)
          ? c.candidateRequirements.availabilityDays.filter((d) => d !== day)
          : [...c.candidateRequirements.availabilityDays, day],
      },
    }));
  }, []);

  const addRoleOpening = useCallback(() => {
    setRecruitmentForm((c) => {
      if (c.roleOpenings.some((e) => e.role === c.pendingRole)) {
        return {
          ...c,
          roleError: t('feed.error.roleDuplicate', {
            role: recruitmentRoleByValue.get(c.pendingRole)?.label ?? c.pendingRole,
          }),
        };
      }
      if (c.paidWork && c.pendingCompensationAmount.trim()) {
        const v = Number(c.pendingCompensationAmount);
        if (Number.isNaN(v) || v < 0) {
          return { ...c, roleError: t('feed.error.valuePositive') };
        }
      }
      return {
        ...c,
        roleOpenings: [
          ...c.roleOpenings,
          {
            id: `${c.pendingRole}-${Date.now()}`,
            role: c.pendingRole,
            compensationAmount: c.pendingCompensationAmount,
          },
        ],
        pendingCompensationAmount: '',
        pendingRole: 'RAW',
        showRoleInput: false,
        roleError: '',
      };
    });
  }, [recruitmentRoleByValue, t]);

  const removeRoleOpening = useCallback((id: string) => {
    setRecruitmentForm((c) => ({
      ...c,
      roleOpenings: c.roleOpenings.filter((e) => e.id !== id),
      roleError: '',
    }));
  }, []);

  const addSocialLink = useCallback(() => {
    setRecruitmentForm((c) => {
      const v = c.pendingSocialValue.trim();
      const meta = contactPlatformMeta[c.pendingSocialPlatform];
      if (!v) {
        return {
          ...c,
          socialError: t('feed.error.platformRequired', { platform: meta.label }),
        };
      }
      if (c.socialLinks.some((e) => e.platform === c.pendingSocialPlatform)) {
        return {
          ...c,
          socialError: t('feed.error.platformDuplicate', { platform: meta.label }),
        };
      }
      return {
        ...c,
        socialLinks: [
          ...c.socialLinks,
          {
            id: `${c.pendingSocialPlatform}-${Date.now()}`,
            platform: c.pendingSocialPlatform,
            value: v,
          },
        ],
        pendingSocialValue: '',
        pendingSocialPlatform: 'discord',
        showSocialInput: false,
        socialError: '',
      };
    });
  }, [contactPlatformMeta, t]);

  const removeSocialLink = useCallback((id: string) => {
    setRecruitmentForm((c) => ({
      ...c,
      socialLinks: c.socialLinks.filter((e) => e.id !== id),
      socialError: '',
    }));
  }, []);

  const handlePaidWorkToggle = useCallback((value: boolean) => {
    setRecruitmentForm((current) => ({
      ...current,
      paidWork: value,
      roleError: '',
    }));
  }, []);

  const handleRequirementPortfolioChange = useCallback(
    () => toggleCandidateRequirement('portfolio'),
    [toggleCandidateRequirement],
  );
  const handleRequirementExperienceChange = useCallback(
    () => toggleCandidateRequirement('experience'),
    [toggleCandidateRequirement],
  );
  const handleRequirementAvailabilityChange = useCallback(
    () => toggleCandidateRequirement('availability'),
    [toggleCandidateRequirement],
  );
  const handleRequirementContactChange = useCallback(
    () => toggleCandidateRequirement('contact'),
    [toggleCandidateRequirement],
  );

  const resetComposerForms = useCallback(() => {
    setMediaItems([]);
    setRecruitmentForm(createInitialRecruitmentForm());
    setShowcaseForm(createInitialShowcaseForm());
  }, []);

  const resetApplicationForm = useCallback(() => {
    setApplicationForm(createInitialApplicationForm());
  }, []);

  const resetReportForm = useCallback(() => {
    setReportForm(createInitialReportForm());
  }, []);

  return {
    mediaItems,
    uploading,
    recruitmentForm,
    setRecruitmentForm,
    showcaseForm,
    setShowcaseForm,
    applicationForm,
    setApplicationForm,
    reportForm,
    setReportForm,
    handleUploadMedia,
    toggleRequirementAvailabilityDay,
    addRoleOpening,
    removeRoleOpening,
    addSocialLink,
    removeSocialLink,
    handlePaidWorkToggle,
    handleRequirementPortfolioChange,
    handleRequirementExperienceChange,
    handleRequirementAvailabilityChange,
    handleRequirementContactChange,
    resetComposerForms,
    resetApplicationForm,
    resetReportForm,
  };
}

import type {
  FeedContactEntry,
  FeedPostMediaItem,
} from '../../services/scanlationFeed';
import type {
  ApplicationFormState,
  ContactPlatformKey,
  ContactPlatformMeta,
  FeedTab,
  RecruitmentFormState,
  ShowcaseFormState,
} from './ScanlationFeed.types';

interface BuildCreatePostPayloadArgs {
  tab: FeedTab;
  recruitmentForm: RecruitmentFormState;
  showcaseForm: ShowcaseFormState;
  mediaItems: FeedPostMediaItem[];
  contactPlatformMeta: ContactPlatformMeta;
  buildSocialContactEntry: (
    platform: ContactPlatformKey,
    rawValue: string,
  ) => FeedContactEntry;
}

export function buildCreatePostPayload({
  tab,
  recruitmentForm: rf,
  showcaseForm: sf,
  mediaItems,
  contactPlatformMeta,
  buildSocialContactEntry,
}: BuildCreatePostPayloadArgs) {
  if (tab === 'recruitment') {
    const availabilityHours = rf.candidateRequirements.availabilityHoursPerWeek
      ? Number(rf.candidateRequirements.availabilityHoursPerWeek)
      : null;

    return {
      type: 'recruitment',
      title: rf.title,
      summary: rf.summary,
      body: rf.body,
      media: mediaItems,
      recruitment: {
        scanlationName: rf.scanlationName,
        workTitle: rf.workTitle || null,
        roles: rf.roleOpenings.map((e) => e.role),
        roleOpenings: rf.roleOpenings.map((e) => ({
          role: e.role,
          compensationAmount: rf.paidWork ? e.compensationAmount || null : null,
        })),
        experience: rf.experience || null,
        availabilityHoursPerWeek: availabilityHours,
        availabilityDays: rf.candidateRequirements.availabilityDays,
        paidWork: rf.paidWork,
        compensation: rf.paidWork
          ? rf.roleOpenings
              .map((e) => `${e.role}: ${e.compensationAmount || '-'}`)
              .join(' | ')
          : null,
        contactTypes: rf.socialLinks.map(
          (i) => contactPlatformMeta[i.platform].label,
        ),
        contacts: rf.socialLinks.map((i) =>
          buildSocialContactEntry(i.platform, i.value),
        ),
        candidateRequirements: {
          portfolio: rf.candidateRequirements.portfolio,
          experience: rf.candidateRequirements.experience,
          availability: rf.candidateRequirements.availability,
          availabilityHoursPerWeek: availabilityHours,
          availabilityDays: rf.candidateRequirements.availabilityDays,
          availabilityDescription:
            rf.candidateRequirements.availabilityDescription || null,
          contact: rf.candidateRequirements.contact,
        },
      },
    };
  }

  return {
    type: 'showcase',
    title: sf.title,
    summary: sf.summary,
    body: sf.body,
    media: mediaItems,
    showcase: {
      scanlationName: sf.scanlationName,
      workTitle: sf.workTitle,
      chapterLabel: sf.chapterLabel || null,
      description: sf.description || null,
      genres: sf.genres
        .split(',')
        .map((g) => g.trim())
        .filter(Boolean),
    },
  };
}

export function buildApplyPayload(af: ApplicationFormState) {
  return {
    message: af.message,
    experience: af.experience || null,
    availabilityHoursPerWeek: af.availabilityHoursPerWeek
      ? Number(af.availabilityHoursPerWeek)
      : null,
    availabilityDays: af.availabilityDays,
    availabilityDescription: af.availabilityDescription || null,
    preferredContact: {
      type: af.preferredContactType,
      value: af.preferredContactValue,
    },
    portfolioLinks: af.portfolioLinks
      .split(/\r?\n|,/)
      .map((l) => l.trim())
      .filter(Boolean),
  };
}

import { useThemeStore } from '@koma/ui/stores/theme-store';

import ScanlationFeedApplyReportModalsClassic from './scanlation-feed/ScanlationFeedApplyReportModals';
import ScanlationFeedComposerModalClassic from './scanlation-feed/ScanlationFeedComposerModal';
import ScanlationFeedContentClassic from './scanlation-feed/ScanlationFeedContent';
import ScanlationFeedApplyReportModalsNoir from './scanlation-feed/noir/ScanlationFeedApplyReportModals';
import ScanlationFeedComposerModalNoir from './scanlation-feed/noir/ScanlationFeedComposerModal';
import ScanlationFeedContentNoir from './scanlation-feed/noir/ScanlationFeedContent';
import { useScanlationFeedController } from './scanlation-feed/useScanlationFeedController';

import './ScanlationFeedPage.css';

interface ScanlationFeedPageProps {
  onBackDashboard: () => void;
}

export const ScanlationFeedPage = ({
  onBackDashboard,
}: ScanlationFeedPageProps) => {
  const family = useThemeStore((s) => s.family);
  const isNoir = family === 'noir';
  const ctrl = useScanlationFeedController();

  const Content = isNoir ? ScanlationFeedContentNoir : ScanlationFeedContentClassic;
  const ApplyReportModals = isNoir
    ? ScanlationFeedApplyReportModalsNoir
    : ScanlationFeedApplyReportModalsClassic;

  return (
    <div className={isNoir ? 'koma-feed koma-noir relative pb-20' : 'koma-feed'}>
      {/* ScanlationFeedContent is memoized — every prop here must stay
          referentially stable across composer keystrokes (no inline arrows). */}
      <Content
        tab={ctrl.tab}
        canModerate={ctrl.canModerate}
        heroTitle={ctrl.heroTitle}
        composerTypeLabel={ctrl.composerTypeLabel}
        feedback={ctrl.feedback}
        error={ctrl.error}
        loading={ctrl.loading}
        currentUserId={ctrl.currentUserId}
        profile={ctrl.profile}
        rulesAccepted={ctrl.rulesAccepted}
        profileWebhookEnabled={ctrl.profileWebhookEnabled}
        profileWebhook={ctrl.profileWebhook}
        visiblePosts={ctrl.visiblePosts}
        formattedVisiblePostDates={ctrl.formattedVisiblePostDates}
        sentApplications={ctrl.sentApplications}
        receivedApplications={ctrl.receivedApplications}
        reports={ctrl.reports}
        bans={ctrl.bans}
        banTargetUserId={ctrl.banTargetUserId}
        banReason={ctrl.banReason}
        banScope={ctrl.banScope}
        moderationBanScopes={ctrl.moderationBanScopes}
        onBackDashboard={onBackDashboard}
        onTabChange={ctrl.setTab}
        onOpenComposer={ctrl.openComposer}
        onApplyPost={ctrl.setApplyingPost}
        onReportPost={ctrl.setReportingPost}
        onModerationPost={ctrl.handleModerationPost}
        onStartBanFromPost={ctrl.handleStartBanFromPost}
        onRulesAcceptedChange={ctrl.handleRulesAcceptedChange}
        onProfileWebhookEnabledChange={ctrl.handleProfileWebhookEnabledChange}
        onProfileWebhookChange={ctrl.handleProfileWebhookChange}
        onSaveProfile={ctrl.handleSaveProfile}
        setBanTargetUserId={ctrl.setBanTargetUserId}
        setBanReason={ctrl.setBanReason}
        setBanScope={ctrl.setBanScope}
        onResolveReport={ctrl.handleResolveReport}
        onCreateBan={ctrl.handleCreateBan}
      />

      {isNoir ? (
        <ScanlationFeedComposerModalNoir
          open={ctrl.composerOpen}
          tab={ctrl.tab === 'moderation' ? 'recruitment' : ctrl.tab}
          composerTypeLabel={ctrl.composerTypeLabel}
          recruitmentForm={ctrl.recruitmentForm}
          showcaseForm={ctrl.showcaseForm}
          mediaItems={ctrl.mediaItems}
          uploading={ctrl.uploading}
          weekDayOptions={ctrl.weekDayOptions}
          recruitmentRoles={ctrl.recruitmentRoles}
          socialPlatforms={ctrl.socialPlatforms}
          recruitmentRoleByValue={ctrl.recruitmentRoleByValue}
          socialPlatformByValue={ctrl.socialPlatformByValue}
          prefersReducedMotion={ctrl.prefersReducedMotion}
          setOpen={ctrl.setComposerOpen}
          setRecruitmentForm={ctrl.setRecruitmentForm}
          setShowcaseForm={ctrl.setShowcaseForm}
          onPaidWorkToggle={ctrl.handlePaidWorkToggle}
          onRequirementPortfolioChange={ctrl.handleRequirementPortfolioChange}
          onRequirementExperienceChange={ctrl.handleRequirementExperienceChange}
          onRequirementAvailabilityChange={ctrl.handleRequirementAvailabilityChange}
          onRequirementContactChange={ctrl.handleRequirementContactChange}
          onToggleRequirementAvailabilityDay={ctrl.toggleRequirementAvailabilityDay}
          onAddRoleOpening={ctrl.addRoleOpening}
          onRemoveRoleOpening={ctrl.removeRoleOpening}
          onAddSocialLink={ctrl.addSocialLink}
          onRemoveSocialLink={ctrl.removeSocialLink}
          onUploadMedia={(files) => void ctrl.handleUploadMedia(files)}
          onCreatePost={() => void ctrl.handleCreatePost()}
        />
      ) : (
        <ScanlationFeedComposerModalClassic
          open={ctrl.composerOpen}
          tab={ctrl.tab}
          composerTypeLabel={ctrl.composerTypeLabel}
          recruitmentForm={ctrl.recruitmentForm}
          showcaseForm={ctrl.showcaseForm}
          mediaItems={ctrl.mediaItems}
          uploading={ctrl.uploading}
          weekDayOptions={ctrl.weekDayOptions}
          recruitmentRoles={ctrl.recruitmentRoles}
          socialPlatforms={ctrl.socialPlatforms}
          contactPlatformMeta={ctrl.contactPlatformMeta}
          recruitmentRoleByValue={ctrl.recruitmentRoleByValue}
          socialPlatformByValue={ctrl.socialPlatformByValue}
          prefersReducedMotion={ctrl.prefersReducedMotion}
          setOpen={ctrl.setComposerOpen}
          setRecruitmentForm={ctrl.setRecruitmentForm}
          setShowcaseForm={ctrl.setShowcaseForm}
          onPaidWorkToggle={ctrl.handlePaidWorkToggle}
          onRequirementPortfolioChange={ctrl.handleRequirementPortfolioChange}
          onRequirementExperienceChange={ctrl.handleRequirementExperienceChange}
          onRequirementAvailabilityChange={ctrl.handleRequirementAvailabilityChange}
          onRequirementContactChange={ctrl.handleRequirementContactChange}
          onToggleRequirementAvailabilityDay={ctrl.toggleRequirementAvailabilityDay}
          onAddRoleOpening={ctrl.addRoleOpening}
          onRemoveRoleOpening={ctrl.removeRoleOpening}
          onAddSocialLink={ctrl.addSocialLink}
          onRemoveSocialLink={ctrl.removeSocialLink}
          onUploadMedia={(files) => void ctrl.handleUploadMedia(files)}
          onCreatePost={() => void ctrl.handleCreatePost()}
        />
      )}

      <ApplyReportModals
        applyingPost={ctrl.applyingPost}
        reportingPost={ctrl.reportingPost}
        applicationForm={ctrl.applicationForm}
        reportForm={ctrl.reportForm}
        weekDayOptions={ctrl.weekDayOptions}
        reportReasons={ctrl.reportReasons}
        applyPending={ctrl.applyPending}
        reportPending={ctrl.reportPending}
        setApplyingPost={ctrl.setApplyingPost}
        setReportingPost={ctrl.setReportingPost}
        setApplicationForm={ctrl.setApplicationForm}
        setReportForm={ctrl.setReportForm}
        onApply={() => void ctrl.handleApply()}
        onReport={() => void ctrl.handleReport()}
      />
    </div>
  );
};

export default ScanlationFeedPage;

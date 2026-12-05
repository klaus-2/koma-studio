import { BarChart3, Crown, Gauge, ShieldCheck, Trophy } from 'lucide-react';
import { useThemeStore } from '@koma/ui/stores/theme-store';

import { ModelDetailPanel } from '../components/model-rankings/ModelDetailPanel';
import { LeaderboardTable } from '../components/model-rankings/LeaderboardTable';
import { RankingFilters } from '../components/model-rankings/RankingFilters';
import { ReviewComposer } from '../components/model-rankings/ReviewComposer';
import type { RankingMetric } from '../services/modelReviews';
import { useModelRankingsState } from './model-rankings/useModelRankingsState';

import './ModelRankings.css';
import './noir/ModelRankingsNoir.css';

interface ModelRankingsPageProps {
  onBackDashboard: () => void;
}

export const ModelRankingsPage = ({
  onBackDashboard,
}: ModelRankingsPageProps) => {
  const family = useThemeStore((s) => s.family);
  const {
    t,
    user,
    filters,
    setFilters,
    languageOptions,
    selectedModelId,
    selectedModel,
    leaderboardData,
    detailData,
    leaderboardLoading,
    detailLoading,
    leaderboardError,
    detailError,
    reviewMutationError,
    verificationSending,
    composerMode,
    setComposerMode,
    setDetailPage,
    modelsWithoutReviews,
    bestOverall,
    bestCost,
    mutationPending,
    handleSelectModel,
    handleSubmitReview,
    handleDeleteReview,
    handleSendVerification,
  } = useModelRankingsState();

  return (
    <div
      className={
        family === 'noir' ? 'koma-rank-page koma-noir' : 'koma-rank-page'
      }
    >
      <div className="koma-rank-page__bg" aria-hidden="true" />
      <div className="koma-rank-page__halftone" aria-hidden="true" />
      <div
        className="koma-rank-page__orb koma-rank-page__orb--purple"
        aria-hidden="true"
      />
      <div
        className="koma-rank-page__orb koma-rank-page__orb--cyan"
        aria-hidden="true"
      />
      <span className="koma-rank-sfx koma-rank-sfx--tl" aria-hidden="true">
        쾅
      </span>
      <span className="koma-rank-sfx koma-rank-sfx--br" aria-hidden="true">
        휙
      </span>

      <div className="koma-rank-page__container">
        <button
          type="button"
          className="koma-rank-back"
          onClick={onBackDashboard}
        >
          ← {t('ranking.backToDashboard')}
        </button>

        {/* ── Hero ── */}
        <section className="koma-rank-hero">
          <div className="koma-rank-hero__left">
            <div className="koma-rank-hero__icon" aria-hidden="true">
              <Trophy size={20} />
            </div>
            <div>
              <h1 className="koma-rank-hero__title">
                {t('ranking.hero.title')}
              </h1>
              <p className="koma-rank-hero__subtitle">
                {t('ranking.hero.subtitle')}
              </p>
            </div>
          </div>

          <div
            className="koma-rank-stats"
            aria-label={t('ranking.hero.globalStatsAria')}
          >
            <div className="koma-rank-stat">
              <div className="koma-rank-stat__icon koma-rank-stat__icon--purple">
                <BarChart3 size={13} />
              </div>
              <div className="koma-rank-stat__text">
                <span className="koma-rank-stat__value">
                  {leaderboardData?.globalStats.reviewedModelCount ?? 0}
                </span>
                <span className="koma-rank-stat__label">
                  {t('ranking.hero.models')}
                </span>
              </div>
            </div>
            <div className="koma-rank-stat">
              <div className="koma-rank-stat__icon koma-rank-stat__icon--cyan">
                <Gauge size={13} />
              </div>
              <div className="koma-rank-stat__text">
                <span className="koma-rank-stat__value">
                  {leaderboardData?.globalStats.totalReviewCount ?? 0}
                </span>
                <span className="koma-rank-stat__label">
                  {t('ranking.hero.reviews')}
                </span>
              </div>
            </div>
            <div className="koma-rank-stat">
              <div className="koma-rank-stat__icon koma-rank-stat__icon--amber">
                <Crown size={13} />
              </div>
              <div className="koma-rank-stat__text">
                <span className="koma-rank-stat__value">
                  {bestOverall?.name ?? '—'}
                </span>
                <span className="koma-rank-stat__label">
                  {t('ranking.hero.bestOverall')}
                </span>
              </div>
            </div>
            <div className="koma-rank-stat">
              <div className="koma-rank-stat__icon koma-rank-stat__icon--emerald">
                <ShieldCheck size={13} />
              </div>
              <div className="koma-rank-stat__text">
                <span className="koma-rank-stat__value">
                  {bestCost?.name ?? '—'}
                </span>
                <span className="koma-rank-stat__label">
                  {t('ranking.hero.costBenefit')}
                </span>
              </div>
            </div>
          </div>
        </section>

        {/* ── Filters ── */}
        <RankingFilters
          ranking={filters.ranking}
          filters={filters}
          languageOptions={languageOptions}
          onRankingChange={(metric: RankingMetric) =>
            setFilters((c) => ({ ...c, ranking: metric }))
          }
          onFiltersChange={(patch) => setFilters((c) => ({ ...c, ...patch }))}
        />

        {leaderboardError ? (
          <div className="koma-rank-error" role="alert">
            {leaderboardError}
          </div>
        ) : null}
        {leaderboardLoading ? (
          <div className="koma-rank-loading" role="status">
            <div className="koma-rank-loading__spinner" />
            {t('ranking.loading')}
          </div>
        ) : null}

        {/* ── Main layout ── */}
        <div className="koma-rank-layout">
          <LeaderboardTable
            rows={leaderboardData?.leaderboard ?? []}
            ranking={filters.ranking}
            selectedModelId={selectedModelId}
            viewerReviewedModelIds={
              leaderboardData?.viewerReviewedModelIds ?? []
            }
            onSelectModel={handleSelectModel}
          />

          <ModelDetailPanel
            model={selectedModel}
            detail={detailData}
            loading={detailLoading}
            errorMessage={detailError}
            emailVerified={Boolean(user?.emailVerified)}
            verificationSending={verificationSending}
            onStartReview={() => setComposerMode('create')}
            onEditReview={() => setComposerMode('edit')}
            onSendVerificationEmail={handleSendVerification}
            onPageChange={setDetailPage}
            composer={
              composerMode !== 'closed' && selectedModel ? (
                <ReviewComposer
                  modelId={selectedModel.id}
                  modelName={selectedModel.name}
                  initialReview={
                    composerMode === 'edit'
                      ? (detailData?.currentUserReview ?? null)
                      : null
                  }
                  loading={mutationPending}
                  errorMessage={reviewMutationError}
                  disabledReason={
                    user?.emailVerified
                      ? null
                      : t('ranking.error.emailVerificationRequired')
                  }
                  onSubmit={handleSubmitReview}
                  onDelete={handleDeleteReview}
                  onClose={() => setComposerMode('closed')}
                />
              ) : null
            }
          />
        </div>

        {/* ── Discover ── */}
        <section className="koma-rank-discover">
          <div className="koma-rank-discover__header">
            <div>
              <h2 className="koma-rank-discover__title">
                <ShieldCheck size={17} />
                {t('ranking.discover.title')}
              </h2>
              <p className="koma-rank-discover__subtitle">
                {t('ranking.discover.subtitle')}
              </p>
            </div>
            <span className="koma-rank-discover__count">
              {t('ranking.discover.available', {
                count: modelsWithoutReviews.length,
              })}
            </span>
          </div>

          <div className="koma-rank-discover__scroll">
            {modelsWithoutReviews.length === 0 ? (
              <div className="koma-rank-discover__empty">
                {t('ranking.discover.empty')}
              </div>
            ) : (
              modelsWithoutReviews.map((model) => (
                <button
                  key={model.id}
                  type="button"
                  className="koma-rank-discover__card"
                  onClick={() => handleSelectModel(model.id)}
                >
                  <p className="koma-rank-discover__card-name">{model.name}</p>
                  <p className="koma-rank-discover__card-desc">
                    {model.description}
                  </p>
                  <div className="koma-rank-discover__card-pills">
                    <span className="koma-rank-discover__card-pill">
                      {model.stageLabel}
                    </span>
                    <span className="koma-rank-discover__card-pill">
                      {model.sourceType === 'local'
                        ? t('ranking.discover.local')
                        : t('ranking.discover.cloud')}
                    </span>
                  </div>
                </button>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
};

export default ModelRankingsPage;

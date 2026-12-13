import type React from "react";

import { useI18n } from "../../i18n";
import {
  formatRuntimeArtifactBytes,
  formatRuntimeSpeed,
  useRuntimeStartupToast,
} from "./use-runtime-startup-toast";

export const RuntimeStartupToastClassic = () => {
  const { t } = useI18n();
  const {
    hasDesktop,
    runtimeState,
    progressToast,
    bannerToast,
    showBannerToast,
    engineUpdate,
    showEngineUpdateBanner,
    engineUpdateDescription,
    engineUpdateStarting,
    dismissEngineUpdate,
    startEngineUpdate,
    dismissBannerToast,
    triggerBannerAction,
  } = useRuntimeStartupToast(t);

  if (!hasDesktop || !runtimeState) {
    return null;
  }

  if (progressToast) {
    return (
      <div className="koma-progress-toast" role="status" aria-live="polite">
        <div className="koma-progress-toast__header">
          <div className="koma-progress-toast__title-row">
            <span className="auth-spinner" style={{ width: 14, height: 14 }} />
            <p className="koma-progress-toast__title">{progressToast.title}</p>
          </div>
          {progressToast.maxAttempts > 1 ? (
            <span className="koma-progress-toast__version">
              Attempt {Math.max(1, progressToast.attempt)}/{progressToast.maxAttempts}
            </span>
          ) : null}
        </div>

        {progressToast.indeterminate ? (
          <div className="koma-progress-bar" aria-busy="true" />
        ) : (
          <div className="koma-progress-bar">
            <div className="koma-progress-bar__fill" style={{ "--p": progressToast.percent / 100 } as React.CSSProperties} />
          </div>
        )}

        {!progressToast.indeterminate && (
          <div className="koma-progress-toast__meta">
            <span>{progressToast.percent.toFixed(1)}%</span>
            <span>
              {formatRuntimeArtifactBytes(progressToast.transferred)} / {formatRuntimeArtifactBytes(progressToast.total)}
            </span>
          </div>
        )}

        <p className="koma-progress-toast__speed">{progressToast.description}</p>
        {progressToast.speed > 0 ? (
          <p className="koma-progress-toast__speed">{formatRuntimeSpeed(progressToast.speed)}</p>
        ) : null}
      </div>
    );
  }

  if (!showBannerToast) {
    if (!showEngineUpdateBanner || !engineUpdate) {
      return null;
    }

    return (
      <div className="koma-toast" role="status" aria-live="polite">
        <div className="koma-toast__glow" aria-hidden="true" />
        <button
          type="button"
          onClick={dismissEngineUpdate}
          className="koma-toast__close"
          aria-label={t("runtime.engineUpdate.dismissAria")}
        >
          <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
            <path d="M4.293 4.293a1 1 0 011.414 0L8 6.586l2.293-2.293a1 1 0 111.414 1.414L9.414 8l2.293 2.293a1 1 0 01-1.414 1.414L8 9.414l-2.293 2.293a1 1 0 01-1.414-1.414L6.586 8 4.293 5.707a1 1 0 010-1.414z" />
          </svg>
        </button>

        <div className="koma-toast__icon">
          <svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor">
            <path
              fillRule="evenodd"
              d="M10 18a8 8 0 100-16 8 8 0 000 16zm1-11a1 1 0 10-2 0v3.586L7.707 9.293a1 1 0 00-1.414 1.414l3 3a1 1 0 001.414 0l3-3a1 1 0 00-1.414-1.414L11 10.586V7z"
              clipRule="evenodd"
            />
          </svg>
        </div>

        <div className="koma-toast__body">
          <h3 className="koma-toast__title">{t("runtime.engineUpdate.title")}</h3>
          <p className="koma-toast__desc">{engineUpdateDescription}</p>
        </div>

        <div className="koma-toast__actions">
          <button
            type="button"
            disabled={engineUpdateStarting}
            onClick={startEngineUpdate}
            className="koma-toast__btn koma-toast__btn--primary"
          >
            {engineUpdateStarting
              ? t("runtime.engineUpdate.updating")
              : t("runtime.engineUpdate.updateNow")}
          </button>
          <button
            type="button"
            disabled={engineUpdateStarting}
            onClick={dismissEngineUpdate}
            className="koma-toast__btn koma-toast__btn--ghost"
          >
            {t("runtime.engineUpdate.later")}
          </button>
        </div>
      </div>
    );
  }

  if (!bannerToast) {
    return null;
  }

  return (
    <div className="koma-toast" role={runtimeState.status === "error" ? "alert" : "status"} aria-live="polite">
      <div className="koma-toast__glow" aria-hidden="true" />
      <button
        type="button"
        onClick={dismissBannerToast}
        className="koma-toast__close"
        aria-label="Dismiss runtime notice"
      >
        <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
          <path d="M4.293 4.293a1 1 0 011.414 0L8 6.586l2.293-2.293a1 1 0 111.414 1.414L9.414 8l2.293 2.293a1 1 0 01-1.414 1.414L8 9.414l-2.293 2.293a1 1 0 01-1.414-1.414L6.586 8 4.293 5.707a1 1 0 010-1.414z" />
        </svg>
      </button>
      <div className="koma-toast__icon">
        {runtimeState.status === "ready" ? (
          <svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor">
            <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
          </svg>
        ) : (
          <svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor">
            <path fillRule="evenodd" d="M8.257 3.099c.765-1.36 2.72-1.36 3.486 0l6.516 11.59c.75 1.334-.213 2.99-1.742 2.99H3.483c-1.53 0-2.492-1.656-1.743-2.99L8.257 3.1zM11 13a1 1 0 10-2 0 1 1 0 002 0zm-1-6a1 1 0 00-1 1v3a1 1 0 102 0V8a1 1 0 00-1-1z" clipRule="evenodd" />
          </svg>
        )}
      </div>
      <div className="koma-toast__body">
        <h3 className="koma-toast__title">{bannerToast.title}</h3>
        <p className="koma-toast__desc">{bannerToast.description}</p>
        {bannerToast.action && (
          <div className="koma-toast__actions">
            <button
              type="button"
              disabled={engineUpdateStarting}
              className="koma-toast__btn koma-toast__btn--primary"
              onClick={triggerBannerAction}
            >
              {t(bannerToast.action.labelKey)}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default RuntimeStartupToastClassic;

import { m, AnimatePresence } from "framer-motion";
import { CheckCircle2, AlertTriangle, DownloadCloud, X, Zap } from "lucide-react";

import { useI18n } from "../../../i18n";
import { StripeBar, btnPrimary, btnGhost } from "../../system/v2/kit";
import {
  formatRuntimeArtifactBytes,
  formatRuntimeSpeed,
  useRuntimeStartupToast,
} from "../use-runtime-startup-toast";

export const RuntimeStartupToastNoir = () => {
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

  if (!hasDesktop || !runtimeState) return null;

  if (progressToast) {
    return (
      <m.div
        initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}
        transition={{ type: "spring", stiffness: 340, damping: 28 }}
        className="glass panel-cut-sm fixed bottom-5 right-5 z-[125] w-[min(300px,calc(100vw-2rem))] border border-paper/10 p-3.5"
        role="status" aria-live="polite"
      >
        <span aria-hidden className="absolute left-0 top-0 h-full w-[3px] bg-azure" />
        <div className="mb-2 flex items-baseline justify-between gap-2 pe-1">
          <p className="font-mono text-[10px] font-bold uppercase tracking-[0.14em] text-paper">
            <span className="blink text-azure">●</span> {progressToast.title}
          </p>
          {progressToast.maxAttempts > 1 && (
            <span className="border border-paper/15 px-1.5 py-0.5 font-mono text-[8px] text-paper/40">
              {Math.max(1, progressToast.attempt)}/{progressToast.maxAttempts}
            </span>
          )}
        </div>

        {progressToast.indeterminate ? (
          <div
            className="halftone-red h-2 w-full animate-pulse border border-paper/10 bg-ink-3"
            aria-busy="true"
          />
        ) : (
          <StripeBar percent={progressToast.percent} />
        )}

        <div className="mt-1.5 flex justify-between font-mono text-[9px] text-paper/50">
          {progressToast.indeterminate ? (
            <span className="text-azure">warmup…</span>
          ) : (
            <span className="font-bold text-azure">{progressToast.percent.toFixed(1)}%</span>
          )}
          {!progressToast.indeterminate && (
            <span>
              {formatRuntimeArtifactBytes(progressToast.transferred)} / {formatRuntimeArtifactBytes(progressToast.total)}
            </span>
          )}
        </div>
        <p className="mt-1 font-mono text-[9px] text-paper/40">{progressToast.description}</p>
        {progressToast.speed > 0 && (
          <p className="mt-0.5 inline-flex items-center gap-1 font-mono text-[9px] text-gold">
            <Zap size={9} fill="currentColor" /> {formatRuntimeSpeed(progressToast.speed)}
          </p>
        )}
      </m.div>
    );
  }

  if (!showBannerToast) {
    if (!showEngineUpdateBanner || !engineUpdate) return null;

    return (
      <AnimatePresence>
        <m.div
          initial={{ opacity: 0, y: 24, x: 8 }} animate={{ opacity: 1, y: 0, x: 0 }} exit={{ opacity: 0, y: 12 }}
          transition={{ type: "spring", stiffness: 340, damping: 28 }}
          className="glass panel-cut fixed bottom-5 right-5 z-[125] w-[min(380px,calc(100vw-2rem))] border border-paper/10 p-4"
          role="status" aria-live="polite"
        >
          <span aria-hidden className="absolute left-0 top-0 h-full w-[3px] bg-azure" />
          <button type="button" onClick={dismissEngineUpdate}
            aria-label={t("runtime.engineUpdate.dismissAria")}
            className="absolute right-2 top-2 p-1 text-paper/35 transition-colors hover:text-crimson">
            <X size={12} />
          </button>

          <div className="flex items-start gap-3 pe-5">
            <m.span aria-hidden
              initial={{ rotate: -10, scale: 0.7 }} animate={{ rotate: 0, scale: 1 }}
              transition={{ type: "spring", stiffness: 320, damping: 16 }}
              className="panel-cut-sm flex h-9 w-9 shrink-0 items-center justify-center border border-azure bg-azure/10 text-azure">
              <DownloadCloud size={15} />
            </m.span>
            <div className="min-w-0">
              <p className="kicker !text-[9px]">// RUNTIME ENGINE</p>
              <h3 className="font-display text-sm font-black uppercase tracking-tight text-paper">
                {t("runtime.engineUpdate.title")}
              </h3>
              <p className="mt-0.5 font-mono text-[10px] text-paper/50">{engineUpdateDescription}</p>
            </div>
          </div>

          <div className="mt-3 flex gap-2 border-t border-paper/8 pt-3">
            <button
              type="button"
              disabled={engineUpdateStarting}
              onClick={startEngineUpdate}
              className={`${btnPrimary} flex-1`}
            >
              {engineUpdateStarting
                ? t("runtime.engineUpdate.updating")
                : t("runtime.engineUpdate.updateNow")}
            </button>
            <button
              type="button"
              disabled={engineUpdateStarting}
              onClick={dismissEngineUpdate}
              className={btnGhost}
            >
              {t("runtime.engineUpdate.later")}
            </button>
          </div>
        </m.div>
      </AnimatePresence>
    );
  }

  if (!bannerToast) return null;

  const isError = runtimeState.status === "error";
  const tone = runtimeState.status === "ready"
    ? { bar: "bg-mint", icon: "border-mint bg-mint/10 text-mint", Icon: CheckCircle2 }
    : { bar: isError ? "bg-crimson" : "bg-gold", icon: isError ? "border-crimson bg-crimson/10 text-crimson" : "border-gold bg-gold/10 text-gold", Icon: AlertTriangle };

  return (
    <AnimatePresence>
      <m.div
        initial={{ opacity: 0, y: 24, x: 8 }} animate={{ opacity: 1, y: 0, x: 0 }} exit={{ opacity: 0, y: 12 }}
        transition={{ type: "spring", stiffness: 340, damping: 28 }}
        className="glass panel-cut fixed bottom-5 right-5 z-[125] w-[min(360px,calc(100vw-2rem))] border border-paper/10 p-4"
        role={isError ? "alert" : "status"} aria-live="polite"
      >
        <span aria-hidden className={`absolute left-0 top-0 h-full w-[3px] ${tone.bar}`} />
        <button type="button" aria-label="Dismiss runtime notice"
          className="absolute right-2 top-2 p-1 text-paper/35 transition-colors hover:text-crimson"
          onClick={dismissBannerToast}>
          <X size={12} />
        </button>

        <div className="flex items-start gap-3 pe-5">
          <m.span aria-hidden
            initial={{ rotate: -10, scale: 0.7 }} animate={{ rotate: 0, scale: 1 }}
            transition={{ type: "spring", stiffness: 320, damping: 16 }}
            className={`panel-cut-sm flex h-9 w-9 shrink-0 items-center justify-center border ${tone.icon}`}>
            <tone.Icon size={15} />
          </m.span>
          <div className="min-w-0">
            <p className="kicker !text-[9px]">// RUNTIME</p>
            <h3 className="font-display text-sm font-black uppercase tracking-tight text-paper">
              {bannerToast.title}
            </h3>
            <p className="mt-0.5 font-mono text-[10px] text-paper/50">{bannerToast.description}</p>
            {bannerToast.action && (
              <div className="mt-2">
                <button
                  type="button"
                  disabled={engineUpdateStarting}
                  className={btnPrimary}
                  onClick={triggerBannerAction}
                >
                  {t(bannerToast.action.labelKey)}
                </button>
              </div>
            )}
          </div>
        </div>
      </m.div>
    </AnimatePresence>
  );
};

export default RuntimeStartupToastNoir;

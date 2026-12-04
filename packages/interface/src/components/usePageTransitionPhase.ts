import { useCallback, useEffect, useRef, useState } from "react";

export type TransitionVariant = "default" | "panels" | "minimal";
export type TransitionPhase = "idle" | "entering" | "visible" | "exiting" | "done";

export interface PageTransitionProps {
  active: boolean;
  variant?: TransitionVariant;
  message?: string;
  minDuration?: number;
  onExitComplete?: () => void;
}

export const ENTER_DURATION = 450;
export const EXIT_DURATION = 500;
const TIP_ROTATION_INTERVAL_MS = 2200;

interface UsePageTransitionPhaseArgs {
  active: boolean;
  message?: string;
  minDuration: number;
  tipsCount: number;
  onExitComplete?: () => void;
}

export function usePageTransitionPhase({
  active,
  message,
  minDuration,
  tipsCount,
  onExitComplete,
}: UsePageTransitionPhaseArgs): { phase: TransitionPhase; tipIndex: number } {
  const [phase, setPhase] = useState<TransitionPhase>("idle");
  const [tipIndex, setTipIndex] = useState(0);

  const enteredAtRef = useRef(0);
  const phaseRef = useRef<TransitionPhase>("idle");
  const onExitCompleteRef = useRef(onExitComplete);

  const updatePhase = useCallback((nextPhase: TransitionPhase) => {
    phaseRef.current = nextPhase;
    setPhase(nextPhase);
  }, []);

  useEffect(() => {
    onExitCompleteRef.current = onExitComplete;
  }, [onExitComplete]);

  useEffect(() => {
    if (active) {
      if (phaseRef.current !== "entering" && phaseRef.current !== "visible") {
        enteredAtRef.current = Date.now();
        updatePhase("entering");
      }
      return;
    }
    if (phaseRef.current !== "entering" && phaseRef.current !== "visible") {
      return;
    }
    const remaining = Math.max(0, minDuration - (Date.now() - enteredAtRef.current));
    const timer = setTimeout(() => updatePhase("exiting"), remaining);
    return () => clearTimeout(timer);
  }, [active, minDuration, updatePhase]);

  useEffect(() => {
    if (phase !== "entering") {
      return;
    }
    const timer = setTimeout(() => updatePhase("visible"), ENTER_DURATION);
    return () => clearTimeout(timer);
  }, [phase, updatePhase]);

  useEffect(() => {
    if (phase !== "exiting") {
      return;
    }
    const timer = setTimeout(() => {
      updatePhase("done");
      onExitCompleteRef.current?.();
    }, EXIT_DURATION);
    return () => clearTimeout(timer);
  }, [phase, updatePhase]);

  useEffect(() => {
    if (phase !== "visible" || Boolean(message) || tipsCount <= 0) {
      return;
    }
    const intervalId = setInterval(() => {
      setTipIndex((current) => (current + 1) % tipsCount);
    }, TIP_ROTATION_INTERVAL_MS);
    return () => clearInterval(intervalId);
  }, [message, phase, tipsCount]);

  return { phase, tipIndex };
}

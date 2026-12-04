import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ENTER_DURATION,
  EXIT_DURATION,
  usePageTransitionPhase,
} from "./usePageTransitionPhase";

describe("usePageTransitionPhase", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("transitions idle -> entering -> visible -> exiting -> done and fires onExitComplete once", () => {
    const onExitComplete = vi.fn();

    const { result, rerender } = renderHook(
      ({ active }) =>
        usePageTransitionPhase({
          active,
          minDuration: 600,
          tipsCount: 3,
          onExitComplete,
        }),
      { initialProps: { active: false } },
    );

    expect(result.current.phase).toBe("idle");

    rerender({ active: true });
    expect(result.current.phase).toBe("entering");

    act(() => {
      vi.advanceTimersByTime(ENTER_DURATION);
    });
    expect(result.current.phase).toBe("visible");

    rerender({ active: false });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(result.current.phase).toBe("exiting");

    act(() => {
      vi.advanceTimersByTime(EXIT_DURATION);
    });
    expect(result.current.phase).toBe("done");
    expect(onExitComplete).toHaveBeenCalledTimes(1);
  });
});

import { act, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";

import { useWorkspaceHistory } from "./useWorkspaceHistory";

interface Snapshot {
  readonly id: string;
}

const deferred = (): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
} => {
  let resolve: () => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe("useWorkspaceHistory", () => {
  it("ignores a second undo while the first restore is still running", async () => {
    const gate = deferred();
    const disposed: string[] = [];
    const onRestore = vi.fn(() => gate.promise);
    const { result } = renderHook(() =>
      useWorkspaceHistory<Snapshot>({
        onRestore,
        disposeSnapshot: (snapshot) => {
          disposed.push(snapshot.id);
        },
      }),
    );

    act(() => {
      result.current.setBaseline({ id: "base" });
      result.current.commit({ id: "next" });
    });

    let first = Promise.resolve(false);
    let second = Promise.resolve(true);
    act(() => {
      first = result.current.undo();
      second = result.current.undo();
    });

    await act(async () => {
      expect(await second).toBe(false);
      gate.resolve();
      expect(await first).toBe(true);
    });

    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(onRestore).toHaveBeenCalledWith({ id: "base" });
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(true);
    expect(disposed).toEqual([]);
  });

  it("keeps the stacks when a restore rejects and allows the next undo", async () => {
    const disposed: string[] = [];
    const onRestore = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("restore failed"))
      .mockResolvedValue(undefined);
    const { result } = renderHook(() =>
      useWorkspaceHistory<Snapshot>({
        onRestore,
        disposeSnapshot: (snapshot) => {
          disposed.push(snapshot.id);
        },
      }),
    );

    act(() => {
      result.current.setBaseline({ id: "base" });
      result.current.commit({ id: "next" });
    });

    await act(async () => {
      expect(await result.current.undo()).toBe(false);
    });
    expect(result.current.isRestoringRef.current).toBe(false);
    expect(result.current.canUndo).toBe(true);
    expect(result.current.canRedo).toBe(false);

    await act(async () => {
      expect(await result.current.undo()).toBe(true);
    });
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(true);
    expect(disposed).toEqual([]);
  });

  it("does not dispose live snapshots when disposeSnapshot changes identity", () => {
    const firstDisposed: string[] = [];
    const secondDisposed: string[] = [];
    const { result, rerender, unmount } = renderHook(
      (props: { dispose: (snapshot: Snapshot) => void }) =>
        useWorkspaceHistory<Snapshot>({
          onRestore: () => undefined,
          disposeSnapshot: props.dispose,
        }),
      {
        initialProps: {
          dispose: (snapshot: Snapshot) => {
            firstDisposed.push(snapshot.id);
          },
        },
      },
    );

    act(() => {
      result.current.setBaseline({ id: "base" });
      result.current.commit({ id: "next" });
    });

    rerender({
      dispose: (snapshot: Snapshot) => {
        secondDisposed.push(snapshot.id);
      },
    });
    expect(firstDisposed).toEqual([]);
    expect(secondDisposed).toEqual([]);

    unmount();
    expect(secondDisposed.sort()).toEqual(["base", "next"]);
    expect(firstDisposed).toEqual([]);
  });

  it("disposes each snapshot once under StrictMode", () => {
    const disposed: string[] = [];
    const { result, unmount } = renderHook(
      () =>
        useWorkspaceHistory<Snapshot>({
          onRestore: () => undefined,
          disposeSnapshot: (snapshot) => {
            disposed.push(snapshot.id);
          },
        }),
      { wrapper: StrictMode },
    );

    act(() => {
      result.current.setBaseline({ id: "base" });
      result.current.commit({ id: "next" });
    });
    unmount();

    expect(disposed.filter((id) => id === "base")).toHaveLength(1);
    expect(disposed.filter((id) => id === "next")).toHaveLength(1);
  });

  it("does not let a stale restore overwrite a baseline set while it was in flight", async () => {
    const gate = deferred();
    const disposed: string[] = [];
    const { result } = renderHook(() =>
      useWorkspaceHistory<Snapshot>({
        onRestore: () => gate.promise,
        disposeSnapshot: (snapshot) => {
          disposed.push(snapshot.id);
        },
      }),
    );

    act(() => {
      result.current.setBaseline({ id: "base" });
      result.current.commit({ id: "next" });
    });

    let pending = Promise.resolve(true);
    act(() => {
      pending = result.current.undo();
    });
    act(() => {
      result.current.setBaseline({ id: "fresh" });
    });
    await act(async () => {
      gate.resolve();
      expect(await pending).toBe(false);
    });

    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(false);
    expect(result.current.isRestoringRef.current).toBe(false);
    expect(disposed.sort()).toEqual(["base", "next"]);
  });

  it("ignores redo during an in-flight undo and recovers from synchronous onRestore throws", async () => {
    const gate = deferred();
    const onRestore = vi
      .fn<(snapshot: Snapshot) => Promise<void> | void>()
      .mockImplementationOnce(() => {
        throw new Error("sync boom");
      })
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => gate.promise);
    const { result } = renderHook(() =>
      useWorkspaceHistory<Snapshot>({ onRestore }),
    );

    act(() => {
      result.current.setBaseline({ id: "s1" });
      result.current.commit({ id: "s2" });
      result.current.commit({ id: "s3" });
    });

    await act(async () => {
      expect(await result.current.undo()).toBe(false);
    });
    expect(result.current.isRestoringRef.current).toBe(false);
    expect(result.current.canUndo).toBe(true);
    expect(result.current.canRedo).toBe(false);

    // Move back to s2 so both undo (to s1) and redo (to s3) are available.
    await act(async () => {
      expect(await result.current.undo()).toBe(true);
    });
    expect(result.current.canUndo).toBe(true);
    expect(result.current.canRedo).toBe(true);

    let pendingUndo = Promise.resolve(false);
    let blockedRedo = Promise.resolve(true);
    act(() => {
      pendingUndo = result.current.undo();
      blockedRedo = result.current.redo();
    });

    await act(async () => {
      expect(await blockedRedo).toBe(false);
      gate.resolve();
      expect(await pendingUndo).toBe(true);
    });
    expect(onRestore).toHaveBeenCalledTimes(3);
    expect(onRestore).toHaveBeenLastCalledWith({ id: "s1" });
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(true);
  });

  it("keeps isRestoringRef active when a superseded pre-reset restore settles during a newer restore", async () => {
    const staleGate = deferred();
    const freshGate = deferred();
    const onRestore = vi
      .fn<(snapshot: Snapshot) => Promise<void>>()
      .mockImplementationOnce(() => staleGate.promise)
      .mockImplementationOnce(() => freshGate.promise);
    const { result } = renderHook(() =>
      useWorkspaceHistory<Snapshot>({ onRestore }),
    );

    act(() => {
      result.current.setBaseline({ id: "old-1" });
      result.current.commit({ id: "old-2" });
    });

    let staleUndo = Promise.resolve(true);
    act(() => {
      staleUndo = result.current.undo();
    });
    expect(result.current.isRestoringRef.current).toBe(true);

    // Reset while staleUndo is in flight, commit on the fresh timeline, and start a fresh undo.
    let freshUndo = Promise.resolve(false);
    act(() => {
      result.current.reset({ id: "new-1" });
      result.current.commit({ id: "new-2" });
      freshUndo = result.current.undo();
    });
    expect(result.current.isRestoringRef.current).toBe(true);

    // Settling the stale restore must not clear isRestoringRef for freshUndo.
    await act(async () => {
      staleGate.resolve();
      expect(await staleUndo).toBe(false);
    });
    expect(result.current.isRestoringRef.current).toBe(true);

    await act(async () => {
      freshGate.resolve();
      expect(await freshUndo).toBe(true);
    });
    expect(result.current.isRestoringRef.current).toBe(false);
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(true);
  });
});

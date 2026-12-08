import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";

interface UseWorkspaceHistoryArgs<T> {
  limit?: number;
  onRestore: (snapshot: T) => Promise<void> | void;
  disposeSnapshot?: (snapshot: T) => void;
}

export interface WorkspaceHistoryHandle<T> {
  canUndo: boolean;
  canRedo: boolean;
  setBaseline: (snapshot: T) => void;
  reset: (snapshot?: T | null) => void;
  commit: (snapshot: T) => void;
  queueCommit: (getSnapshot: () => T, delayMs?: number) => void;
  undo: () => Promise<boolean>;
  redo: () => Promise<boolean>;
  cancelPendingCommit: () => void;
  isRestoringRef: MutableRefObject<boolean>;
}

export function useWorkspaceHistory<T>({
  limit = 40,
  onRestore,
  disposeSnapshot,
}: UseWorkspaceHistoryArgs<T>): WorkspaceHistoryHandle<T> {
  const undoStackRef = useRef<T[]>([]);
  const redoStackRef = useRef<T[]>([]);
  const currentRef = useRef<T | null>(null);
  const pendingTimerRef = useRef<number | null>(null);
  const isRestoringRef = useRef(false);
  const restoreGenerationRef = useRef(0);
  const disposeSnapshotRef = useRef(disposeSnapshot);
  disposeSnapshotRef.current = disposeSnapshot;
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  const syncAvailability = useCallback(() => {
    setCanUndo(undoStackRef.current.length > 0);
    setCanRedo(redoStackRef.current.length > 0);
  }, []);

  const disposeSnapshotSafe = useCallback(
    (snapshot: T | null | undefined) => {
      const dispose = disposeSnapshotRef.current;
      if (snapshot == null || !dispose) return;
      dispose(snapshot);
    },
    [],
  );

  const disposeSnapshotList = useCallback(
    (snapshots: T[]) => {
      snapshots.forEach((snapshot) => {
        disposeSnapshotSafe(snapshot);
      });
    },
    [disposeSnapshotSafe],
  );

  const cancelPendingCommit = useCallback(() => {
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
  }, []);

  const setBaseline = useCallback((snapshot: T) => {
    restoreGenerationRef.current += 1;
    isRestoringRef.current = false;
    cancelPendingCommit();
    const previousCurrent = currentRef.current;
    const previousUndo = undoStackRef.current;
    const previousRedo = redoStackRef.current;
    currentRef.current = snapshot;
    undoStackRef.current = [];
    redoStackRef.current = [];
    disposeSnapshotSafe(previousCurrent);
    disposeSnapshotList(previousUndo);
    disposeSnapshotList(previousRedo);
    syncAvailability();
  }, [
    cancelPendingCommit,
    disposeSnapshotList,
    disposeSnapshotSafe,
    syncAvailability,
  ]);

  const reset = useCallback((snapshot?: T | null) => {
    restoreGenerationRef.current += 1;
    isRestoringRef.current = false;
    cancelPendingCommit();
    const previousCurrent = currentRef.current;
    const previousUndo = undoStackRef.current;
    const previousRedo = redoStackRef.current;
    currentRef.current = snapshot ?? null;
    undoStackRef.current = [];
    redoStackRef.current = [];
    disposeSnapshotSafe(previousCurrent);
    disposeSnapshotList(previousUndo);
    disposeSnapshotList(previousRedo);
    syncAvailability();
  }, [
    cancelPendingCommit,
    disposeSnapshotList,
    disposeSnapshotSafe,
    syncAvailability,
  ]);

  const commit = useCallback((snapshot: T) => {
    if (isRestoringRef.current) return;
    cancelPendingCommit();

    if (currentRef.current !== null) {
      undoStackRef.current.push(currentRef.current);
      if (undoStackRef.current.length > limit) {
        const discarded = undoStackRef.current.shift();
        disposeSnapshotSafe(discarded);
      }
    }

    disposeSnapshotList(redoStackRef.current);
    currentRef.current = snapshot;
    redoStackRef.current = [];
    syncAvailability();
  }, [
    cancelPendingCommit,
    disposeSnapshotList,
    disposeSnapshotSafe,
    limit,
    syncAvailability,
  ]);

  const queueCommit = useCallback((getSnapshot: () => T, delayMs = 300) => {
    if (isRestoringRef.current) return;
    cancelPendingCommit();
    pendingTimerRef.current = window.setTimeout(() => {
      pendingTimerRef.current = null;
      commit(getSnapshot());
    }, delayMs);
  }, [cancelPendingCommit, commit]);

  const moveHistory = useCallback(async (
    source: MutableRefObject<T[]>,
    destination: MutableRefObject<T[]>,
  ): Promise<boolean> => {
    if (
      isRestoringRef.current
      || source.current.length === 0
      || currentRef.current === null
    ) {
      return false;
    }
    const target = source.current[source.current.length - 1];
    if (target === undefined) return false;
    const previous = currentRef.current;
    const generation = restoreGenerationRef.current + 1;
    restoreGenerationRef.current = generation;
    cancelPendingCommit();
    isRestoringRef.current = true;
    try {
      await onRestore(target);
      if (restoreGenerationRef.current !== generation) return false;
      source.current.pop();
      destination.current.push(previous);
      currentRef.current = target;
      return true;
    } catch {
      return false;
    } finally {
      if (restoreGenerationRef.current === generation) {
        isRestoringRef.current = false;
        syncAvailability();
      }
    }
  }, [cancelPendingCommit, onRestore, syncAvailability]);

  const undo = useCallback(
    () => moveHistory(undoStackRef, redoStackRef),
    [moveHistory],
  );

  const redo = useCallback(
    () => moveHistory(redoStackRef, undoStackRef),
    [moveHistory],
  );

  useEffect(() => () => {
    restoreGenerationRef.current += 1;
    isRestoringRef.current = false;
    cancelPendingCommit();
    const dispose = disposeSnapshotRef.current;
    const snapshots = [
      currentRef.current,
      ...undoStackRef.current,
      ...redoStackRef.current,
    ];
    currentRef.current = null;
    undoStackRef.current = [];
    redoStackRef.current = [];
    if (!dispose) return;
    snapshots.forEach((snapshot) => {
      if (snapshot !== null) dispose(snapshot);
    });
  }, [cancelPendingCommit]);

  const handle = useMemo(
    () => ({
      canUndo,
      canRedo,
      setBaseline,
      reset,
      commit,
      queueCommit,
      undo,
      redo,
      cancelPendingCommit,
      isRestoringRef,
    }),
    [
      canUndo,
      canRedo,
      setBaseline,
      reset,
      commit,
      queueCommit,
      undo,
      redo,
      cancelPendingCommit,
    ],
  );
  return handle;
}

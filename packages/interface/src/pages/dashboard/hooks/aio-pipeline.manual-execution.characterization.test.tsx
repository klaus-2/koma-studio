import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string): string => key,
    translateDynamic: (key: string): string => key,
  }),
}));

import { AIO_MANUAL_STAGE_ORDER } from '@/constants/dashboard.constants';
import { useAioManualProgressControls } from '@/hooks/useAioManualProgressControls';
import { useAioManualStageSkip } from '@/hooks/useAioManualStageSkip';
import { useAioPipelineStore } from '@/pages/dashboard/stores/aio-pipeline-store';
import type { AioManualStageStatus, AioPipelineSnapshotKey } from '@/types/dashboard.types';

const initial = useAioPipelineStore.getState();

function makeStatusByStage(
  overrides: Partial<Record<AioPipelineSnapshotKey, AioManualStageStatus>> = {},
): Record<AioPipelineSnapshotKey, AioManualStageStatus> {
  return {
    detectText: 'pending',
    recognizeText: 'locked',
    getTranslations: 'locked',
    segmentText: 'locked',
    cleanImage: 'locked',
    render: 'locked',
    ...overrides,
  };
}

beforeEach(() => {
  useAioPipelineStore.setState(initial, true);
  useAioPipelineStore.setState({
    aioPipelineSnapshots: AIO_MANUAL_STAGE_ORDER.map((key) => ({
      key,
      label: key,
      detectionsByImage: {},
      selectedRegionByImage: {},
      aioDownloads: [],
    })),
    aioManualProgressByImage: {
      'img-1': {
        currentIndex: 0,
        unlockedMaxIndex: 2,
        statusByStage: makeStatusByStage({ detectText: 'done', recognizeText: 'done', getTranslations: 'pending' }),
      },
    },
  });
});

afterEach(() => useAioPipelineStore.setState(initial, true));

describe('aio pipeline manual execution characterization', () => {
  it('setManualStageForActiveImage moves to an unlocked stage', () => {
    const { result } = renderHook(() => useAioManualProgressControls({ activeId: 'img-1' }));
    act(() => result.current.setManualStageForActiveImage(2));
    expect(useAioPipelineStore.getState().aioManualProgressByImage['img-1']?.currentIndex).toBe(2);
  });

  it('setManualStageForActiveImage refuses locked stages', () => {
    const { result } = renderHook(() => useAioManualProgressControls({ activeId: 'img-1' }));
    act(() => result.current.setManualStageForActiveImage(5));
    expect(useAioPipelineStore.getState().aioManualProgressByImage['img-1']?.currentIndex).toBe(0);
  });

  it('completeManualStageForImage advances currentIndex and unlocks the next stage on first completion', () => {
    useAioPipelineStore.setState({
      aioManualProgressByImage: {
        'img-1': {
          currentIndex: 0,
          unlockedMaxIndex: 0,
          statusByStage: makeStatusByStage(),
        },
      },
    });
    const { result } = renderHook(() => useAioManualProgressControls({ activeId: 'img-1' }));
    act(() => result.current.completeManualStageForImage('img-1', 0, 'done'));
    const next = useAioPipelineStore.getState().aioManualProgressByImage['img-1'];
    expect(next?.statusByStage.detectText).toBe('done');
    expect(next?.statusByStage.recognizeText).toBe('pending');
    expect(next?.currentIndex).toBe(1);
    expect(next?.unlockedMaxIndex).toBe(1);
  });

  it('completeManualStageForImage invalidates downstream done stages on rerun', () => {
    const { result } = renderHook(() => useAioManualProgressControls({ activeId: 'img-1' }));
    act(() => result.current.completeManualStageForImage('img-1', 0, 'done'));
    const next = useAioPipelineStore.getState().aioManualProgressByImage['img-1'];
    expect(next?.statusByStage.detectText).toBe('done');
    expect(next?.statusByStage.recognizeText).toBe('pending');
    expect(next?.currentIndex).toBe(0);
  });

  it('skipManualStageForActiveImage completes the current stage as skipped', () => {
    const complete = vi.fn();
    const setStatusMessage = vi.fn();
    const { result } = renderHook(() =>
      useAioManualStageSkip({ activeId: 'img-1', completeManualStageForImage: complete, setStatusMessage }),
    );
    act(() => result.current());
    expect(complete).toHaveBeenCalledWith('img-1', 0, 'skipped');
  });
});

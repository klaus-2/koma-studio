import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string): string => key,
    translateDynamic: (key: string): string => key,
  }),
}));

import { AIO_MANUAL_STAGE_ORDER } from '@/constants/dashboard.constants';
import { useAioManualStageSkip } from '@/hooks/useAioManualStageSkip';
import { useAioPipelineStore } from '@/pages/dashboard/stores/aio-pipeline-store';

const initialPipeline = useAioPipelineStore.getState();

function setup(activeId: string | null) {
  const complete = vi.fn();
  const setStatusMessage = vi.fn();
  const rendered = renderHook(() =>
    useAioManualStageSkip({ activeId, completeManualStageForImage: complete, setStatusMessage }),
  );
  return { ...rendered, complete, setStatusMessage };
}

beforeEach(() => {
  useAioPipelineStore.setState(initialPipeline, true);
});

afterEach(() => {
  useAioPipelineStore.setState(initialPipeline, true);
});

describe('useAioManualStageSkip characterization', () => {
  it('reports missing active image without completing a stage', () => {
    const { result, complete, setStatusMessage } = setup(null);

    act(() => result.current());

    expect(complete).not.toHaveBeenCalled();
    expect(setStatusMessage).toHaveBeenCalledWith('Select an image to skip a stage.');
  });

  it('reports missing progress', () => {
    const { result, complete, setStatusMessage } = setup('img-1');

    act(() => result.current());

    expect(complete).not.toHaveBeenCalled();
    expect(setStatusMessage).toHaveBeenCalledWith('aioManual.progressionNotInitialized');
  });

  it('skips the current stage and announces its label', () => {
    useAioPipelineStore.setState({
      aioManualProgressByImage: {
        'img-1': {
          currentIndex: 1,
          unlockedMaxIndex: 5,
          statusByStage: { detectText: 'done' } as never,
        },
      },
    });
    const { result, complete, setStatusMessage } = setup('img-1');

    act(() => result.current());

    expect(complete).toHaveBeenCalledWith('img-1', 1, 'skipped');
    expect(setStatusMessage).toHaveBeenCalledWith('dashboard.aio.manualStageSkipped');
  });

  it('clamps an out-of-range currentIndex', () => {
    useAioPipelineStore.setState({
      aioManualProgressByImage: {
        'img-1': {
          currentIndex: 999,
          unlockedMaxIndex: 999,
          statusByStage: {} as never,
        },
      },
    });
    const { result, complete } = setup('img-1');

    act(() => result.current());

    expect(complete).toHaveBeenCalledWith(
      'img-1',
      AIO_MANUAL_STAGE_ORDER.length - 1,
      'skipped',
    );
  });
});

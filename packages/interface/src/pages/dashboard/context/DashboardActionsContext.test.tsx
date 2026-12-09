import type { ReactNode } from 'react';
import { render, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  DashboardActionsProvider,
  useDashboardModelsActions,
  useDashboardPipelineActions,
  useDashboardRegionActions,
  useDashboardShellActions,
  type DashboardModelsActionsContextValue,
  type DashboardPipelineActionsContextValue,
  type DashboardRegionActionsContextValue,
  type DashboardShellActionsContextValue,
} from './DashboardActionsContext';

const hooks = [
  ['shell', useDashboardShellActions],
  ['region', useDashboardRegionActions],
  ['pipeline', useDashboardPipelineActions],
  ['models', useDashboardModelsActions],
] as const;

describe('DashboardActionsContext characterization', () => {
  it.each(hooks)('%s hook throws outside the provider', (_name, useHook) => {
    expect(() => renderHook(() => useHook())).toThrow(/must be used within DashboardActionsProvider/);
  });

  it('propagates all four slices through the provider', () => {
    const shell = { marker: 'shell' } as unknown as DashboardShellActionsContextValue;
    const region = { marker: 'region' } as unknown as DashboardRegionActionsContextValue;
    const pipeline = { marker: 'pipeline' } as unknown as DashboardPipelineActionsContextValue;
    const models = { marker: 'models' } as unknown as DashboardModelsActionsContextValue;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <DashboardActionsProvider shell={shell} region={region} pipeline={pipeline} models={models}>
        {children}
      </DashboardActionsProvider>
    );

    expect(renderHook(() => useDashboardShellActions(), { wrapper }).result.current).toBe(shell);
    expect(renderHook(() => useDashboardRegionActions(), { wrapper }).result.current).toBe(region);
    expect(renderHook(() => useDashboardPipelineActions(), { wrapper }).result.current).toBe(pipeline);
    expect(renderHook(() => useDashboardModelsActions(), { wrapper }).result.current).toBe(models);
  });
});

describe('DashboardActionsProvider memoization', () => {
  const sharedNoop = vi.fn();
  function makeSlices(shellMarker = 'shell') {
    const noop = sharedNoop;
    return {
      shell: { marker: shellMarker, noop } as unknown as DashboardShellActionsContextValue,
      region: { marker: 'region', noop } as unknown as DashboardRegionActionsContextValue,
      pipeline: { marker: 'pipeline', noop } as unknown as DashboardPipelineActionsContextValue,
      models: { marker: 'models', noop } as unknown as DashboardModelsActionsContextValue,
    };
  }

  it('does not re-render consumers when all slices are shallow-equal', () => {
    const counts = { shell: 0, region: 0, pipeline: 0, models: 0 };
    const Consumer = ({ kind }: { kind: keyof typeof counts }) => {
      counts[kind] += 1;
      if (kind === 'shell') useDashboardShellActions();
      else if (kind === 'region') useDashboardRegionActions();
      else if (kind === 'pipeline') useDashboardPipelineActions();
      else useDashboardModelsActions();
      return null;
    };
    const initial = makeSlices();
    const children = (
      <>
        <Consumer kind="shell" />
        <Consumer kind="region" />
        <Consumer kind="pipeline" />
        <Consumer kind="models" />
      </>
    );
    const view = render(<DashboardActionsProvider {...initial}>{children}</DashboardActionsProvider>);
    const baseline = { ...counts };

    view.rerender(<DashboardActionsProvider {...makeSlices()}>{children}</DashboardActionsProvider>);

    expect(counts).toEqual(baseline);
  });

  it('re-renders only the shell consumer when shell changes', () => {
    const counts = { shell: 0, region: 0, pipeline: 0, models: 0 };
    const Consumer = ({ kind }: { kind: keyof typeof counts }) => {
      counts[kind] += 1;
      if (kind === 'shell') useDashboardShellActions();
      else if (kind === 'region') useDashboardRegionActions();
      else if (kind === 'pipeline') useDashboardPipelineActions();
      else useDashboardModelsActions();
      return null;
    };
    const initial = makeSlices();
    const children = (
      <>
        <Consumer kind="shell" />
        <Consumer kind="region" />
        <Consumer kind="pipeline" />
        <Consumer kind="models" />
      </>
    );
    const view = render(<DashboardActionsProvider {...initial}>{children}</DashboardActionsProvider>);
    const baseline = { ...counts };

    view.rerender(<DashboardActionsProvider {...makeSlices('shell-2')}>{children}</DashboardActionsProvider>);

    expect(counts.shell).toBe(baseline.shell + 1);
    expect(counts.region).toBe(baseline.region);
    expect(counts.pipeline).toBe(baseline.pipeline);
    expect(counts.models).toBe(baseline.models);
  });
});

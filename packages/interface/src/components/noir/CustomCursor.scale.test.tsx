import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useThemeStore } from '@koma/ui/stores/theme-store';
import { useUiScaleStore } from '@koma/ui/stores/ui-scale-store';
import {
  applyUiScale,
  setUiScaleNativeZoomHandler,
} from '@koma/ui/utils/applyUiScale';

import { CustomCursor } from '../CustomCursor';

describe('CustomCursor UI scale coordinate normalization and skin parity', () => {
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    setUiScaleNativeZoomHandler(null);
    useUiScaleStore.setState({ uiScale: 1, compactDensity: false });
    useThemeStore.setState({ family: 'classic' });
  });

  afterEach(() => {
    setUiScaleNativeZoomHandler(null);
    useUiScaleStore.setState({ uiScale: 1, compactDensity: false });
    useThemeStore.setState({ family: 'classic' });
    vi.unstubAllGlobals();
  });

  it.each(['classic', 'noir'] as const)(
    'divides clientX/clientY by CSS root zoom for %s cursor in browser fallback mode',
    (family) => {
      useThemeStore.setState({ family });
      useUiScaleStore.setState({ uiScale: 1.25 });
      applyUiScale(1.25, false);

      const { container, unmount } = render(<CustomCursor />);
      act(() => {
        document.dispatchEvent(
          new MouseEvent('pointermove', { clientX: 500, clientY: 250, bubbles: true }),
        );
      });

      const dot = container.querySelector<HTMLDivElement>('.koma-cursor__dot');
      expect(dot?.style.transform).toBe('translate3d(400px, 200px, 0)');
      unmount();
    },
  );

  it('keeps 1:1 viewport coordinates when native WebView zoom is active', () => {
    useThemeStore.setState({ family: 'noir' });
    setUiScaleNativeZoomHandler(() => true);
    useUiScaleStore.setState({ uiScale: 1.25 });
    applyUiScale(1.25, false);

    const { container, unmount } = render(<CustomCursor />);
    act(() => {
      document.dispatchEvent(
        new MouseEvent('pointermove', { clientX: 500, clientY: 250, bubbles: true }),
      );
    });

    const dot = container.querySelector<HTMLDivElement>('.koma-cursor__dot');
    expect(dot?.style.transform).toBe('translate3d(500px, 250px, 0)');
    unmount();
  });

  it('renders classic markup when family is classic', () => {
    useThemeStore.setState({ family: 'classic' });

    const { container, unmount } = render(<CustomCursor />);
    const root = container.querySelector<HTMLDivElement>('.koma-cursor');

    expect(root?.className).toContain('koma-cursor--default');
    expect(root?.hasAttribute('data-variant')).toBe(false);
    expect(container.querySelector('.koma-cursor__core')).toBeNull();
    expect(container.querySelectorAll('.koma-cursor__bracket')).toHaveLength(0);
    unmount();
  });

  it('renders noir reticle markup with data-variant, core, and 4 brackets when family is noir', () => {
    useThemeStore.setState({ family: 'noir' });

    const { container, unmount } = render(<CustomCursor />);
    const root = container.querySelector<HTMLDivElement>('.koma-cursor');

    expect(root?.getAttribute('data-variant')).toBe('default');
    expect(container.querySelector('.koma-cursor__core')).not.toBeNull();
    expect(container.querySelectorAll('.koma-cursor__bracket')).toHaveLength(4);
    expect(container.querySelector('.koma-cursor__bracket--tl')).not.toBeNull();
    expect(container.querySelector('.koma-cursor__bracket--tr')).not.toBeNull();
    expect(container.querySelector('.koma-cursor__bracket--bl')).not.toBeNull();
    expect(container.querySelector('.koma-cursor__bracket--br')).not.toBeNull();
    unmount();
  });
});

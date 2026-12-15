// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import InlineTextSelectionOverlay from './InlineTextSelectionOverlay';

describe('InlineTextSelectionOverlay RTL geometry', () => {
  it('places collapsed caret at the right edge for index 0 on an RTL line', () => {
    const { container } = render(
      <InlineTextSelectionOverlay
        selectionStart={0}
        selectionEnd={0}
        caretColor="#111111"
        lines={[
          {
            start: 0,
            end: 10,
            left: 0.2,
            top: 0.3,
            width: 0.6,
            height: 0.2,
            direction: 'rtl',
          },
        ]}
      />,
    );
    const caret = container.querySelector('.koma-render-inline-selection__caret') as HTMLElement | null;
    expect(caret).not.toBeNull();
    expect(caret?.style.left).toBe('80%');
  });

  it('anchors RTL range selection from the right edge of the line', () => {
    const { container } = render(
      <InlineTextSelectionOverlay
        selectionStart={0}
        selectionEnd={5}
        caretColor="#111111"
        lines={[
          {
            start: 0,
            end: 10,
            left: 0.2,
            top: 0.3,
            width: 0.6,
            height: 0.2,
            direction: 'rtl',
          },
        ]}
      />,
    );
    const range = container.querySelector('.koma-render-inline-selection__range') as HTMLElement | null;
    expect(range).not.toBeNull();
    expect(range?.style.left).toBe('50%');
    expect(range?.style.width).toBe('30%');
  });
});

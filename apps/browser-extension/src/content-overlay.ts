export interface PageImageTarget {
  readonly kind: 'img' | 'background-image' | 'canvas';
  readonly src: string;
  readonly width: number;
  readonly height: number;
}

const OVERLAY_ATTR = 'data-koma-overlay';

const extractCssUrl = (bgValue: string): string | null => {
  const match = /url\(["']?([^"')]+)["']?\)/i.exec(bgValue);
  return match?.[1] ?? null;
};

export const collectPageImageTargets = (doc: Document): PageImageTarget[] => {
  const targets: PageImageTarget[] = [];

  for (const img of Array.from(doc.querySelectorAll('img'))) {
    const src = img.currentSrc || img.src;
    if (!src) continue;
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (width >= 150 && height >= 150) {
      targets.push({ kind: 'img', src, width, height });
    }
  }

  for (const el of Array.from(doc.querySelectorAll('*'))) {
    const style = doc.defaultView?.getComputedStyle(el);
    if (!style || style.backgroundImage === 'none') continue;
    const url = extractCssUrl(style.backgroundImage);
    if (!url) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width >= 150 && rect.height >= 150) {
      targets.push({
        kind: 'background-image',
        src: url,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
    }
  }

  for (const canvas of Array.from(doc.querySelectorAll('canvas'))) {
    if (canvas.width >= 150 && canvas.height >= 150) {
      targets.push({
        kind: 'canvas',
        src: `canvas://${canvas.width}x${canvas.height}`,
        width: canvas.width,
        height: canvas.height,
      });
    }
  }

  return targets;
};

export const mountTranslatedOverlay = (
  doc: Document,
  targetElement: HTMLElement,
  renderedDataUrl: string,
): HTMLImageElement => {
  const overlay = doc.createElement('img');
  overlay.setAttribute(OVERLAY_ATTR, 'true');
  overlay.src = renderedDataUrl;
  overlay.style.position = 'absolute';
  overlay.style.inset = '0';
  overlay.style.width = '100%';
  overlay.style.height = '100%';
  overlay.style.pointerEvents = 'none';
  overlay.style.zIndex = '2147483640';

  const parent = targetElement.parentElement;
  if (parent) {
    if (!parent.style.position) {
      parent.style.position = 'relative';
    }
    parent.appendChild(overlay);
  }
  return overlay;
};

export const clearTranslatedOverlays = (doc: Document): number => {
  const nodes = Array.from(doc.querySelectorAll(`[${OVERLAY_ATTR}="true"]`));
  for (const node of nodes) {
    node.remove();
  }
  return nodes.length;
};

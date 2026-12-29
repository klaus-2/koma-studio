import { canvasToBlob } from '../../../utils/dashboard.rendering.utils';
import type { DewatermarkRoi } from './dewatermarkTypes';

export async function composeBoxRepair(
  original: Blob,
  editedPage: Blob,
  boxes: readonly DewatermarkRoi[],
  protection?: { source: Blob; boxes: readonly DewatermarkRoi[] },
): Promise<Blob | null> {
  const source = await createImageBitmap(original);
  try {
    const edited = await createImageBitmap(editedPage);
    const canvas = document.createElement('canvas');
    try {
      if (source.width !== edited.width || source.height !== edited.height) return null;
      canvas.width = source.width;
      canvas.height = source.height;
      const context = canvas.getContext('2d');
      if (!context) return null;
      context.drawImage(source, 0, 0);
      context.beginPath();
      for (const box of boxes) context.rect(box.x, box.y, box.width, box.height);
      context.clip();
      context.drawImage(edited, 0, 0);
      if (protection) {
        const originalPage = await createImageBitmap(protection.source);
        try {
          for (const { x, y, width, height } of protection.boxes) {
            context.clearRect(x, y, width, height);
            context.drawImage(originalPage, x, y, width, height, x, y, width, height);
          }
        } finally {
          originalPage.close();
        }
      }
      return await canvasToBlob(canvas, 'image/png', 1);
    } finally {
      edited.close();
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    source.close();
  }
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import { useExportStore } from '../stores/export-store';
import { useStatusStore } from '../stores/status-store';
import { triggerBlobDownload } from './export-download';

const saveBlobMock = vi.hoisted(() =>
  vi.fn<
    (payload: { defaultFileName: string; data: ArrayBuffer }) => Promise<{
      cancelled: boolean;
      filePath: string | null;
    }>
  >(),
);

vi.mock('../../../lib/desktop-bridge', () => ({
  desktopBridge: {
    desktop: {
      files: {
        saveBlob: saveBlobMock,
      },
    },
  },
}));

describe('triggerBlobDownload', () => {
  afterEach(() => {
    saveBlobMock.mockReset();
    useExportStore.getState().setLastExportedFilePath(null);
    useStatusStore.getState().setStatusMessage('');
    vi.restoreAllMocks();
  });

  it('does not fall back to anchor download when native save dialog is cancelled', async () => {
    saveBlobMock.mockResolvedValueOnce({ cancelled: true, filePath: null });
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock');

    triggerBlobDownload(new Blob(['hello'], { type: 'text/plain' }), 'sample.txt');
    await vi.waitFor(() => {
      expect(saveBlobMock).toHaveBeenCalledTimes(1);
    });

    expect(createObjectURL).not.toHaveBeenCalled();
    expect(useExportStore.getState().lastExportedFilePath).toBeNull();
  });

  it('reports error status without falling back to anchor download when native save fails', async () => {
    saveBlobMock.mockRejectedValueOnce(new Error('Disk full'));
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock');

    triggerBlobDownload(new Blob(['hello'], { type: 'text/plain' }), 'sample.txt');
    await vi.waitFor(() => {
      expect(useStatusStore.getState().statusMessage).toBe('Disk full');
    });

    expect(createObjectURL).not.toHaveBeenCalled();
    expect(useStatusStore.getState().statusMessageTone).toBe('error');
    expect(useExportStore.getState().lastExportedFilePath).toBeNull();
  });
});

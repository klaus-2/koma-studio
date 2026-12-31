import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { setDesktopBridgeProvider } from '@/lib/desktop-bridge';
import { DEFAULT_FILTERS } from '../../../constants/dashboard.constants';
import type { LoadedImage } from '../../../types/dashboard.types';
import { createDirectPageFile } from '../../../utils/page-source';
import { useImageCollectionStore } from '../stores/image-collection-store';
import { useManualToolsStore } from '../stores/manual-tools-store';
import { useRegionEditorStore } from '../stores/region-editor-store';
import { useUiShellStore } from '../stores/ui-shell-store';
import { useWorkspacePersistenceStore } from '../stores/workspace-persistence-store';
import { useAioManualEdits } from './manual-tools';
import { useAioRegionSnapshotSync } from './region-editor.snapshot';
import { useTypographerWorkspace } from './typographer';
import { invalidateWorkspaceHydration, useWorkspacePersistence } from './workspace-persistence';

setDesktopBridgeProvider({ desktop: null, isDesktopRuntime: () => false });

afterEach(() => {
  vi.unstubAllGlobals();
  invalidateWorkspaceHydration();
});

describe('AIO edit history', () => {
  it('keeps consecutive text and brush edits separate for a guest without a save or debounce', async () => {
    const pageId = 'page-1';
    const image: LoadedImage = {
      id: pageId, width: 120, height: 160, rotation: 0, filters: { ...DEFAULT_FILTERS }, url: '',
      file: createDirectPageFile(new File([], 'page.png', { type: 'image/png' })),
    };
    vi.stubGlobal('URL', class extends URL {
      static override createObjectURL() { return 'blob:page'; }
      static override revokeObjectURL = vi.fn();
    });
    useUiShellStore.setState({ mode: 'aio', subMode: 'manual', processing: false });
    useImageCollectionStore.setState({ activeId: pageId, images: [image] });
    useRegionEditorStore.setState({ aioDetectionsByImage: {}, aioSelectedRegionByImage: {} });
    useManualToolsStore.setState({ aioManualImageEditsByImage: {} });
    const { result, unmount } = renderHook(() => {
      const persistence = useWorkspacePersistence({ authUser: null });
      const edits = useAioManualEdits({ getAioDownloadItemForImage: () => null });
      const typographerWorkspace = useTypographerWorkspace({ images: [image] });
      const sync = useAioRegionSnapshotSync({ getAioImageSnapshotIndex: () => -1,
        syncManualStagePreviewToNextStage: vi.fn(), typographerWorkspace });
      return { ...persistence, ...edits, ...sync };
    }, { wrapper: I18nProvider });
    expect(useWorkspacePersistenceStore.getState().workspaceHydrated).toBe(true);
    const readText = () => useRegionEditorStore.getState().aioDetectionsByImage[pageId]?.[0]?.renderText;
    const readPaint = () => result.current.getAioManualImageEditState(pageId).paintLayerDataUrl;
    act(() => {
      for (const renderText of ['First', 'Second']) {
        result.current.applyAioRegionsEditForImage(pageId, [{
          id: 'region', bbox: [0, 0, 80, 60], score: 1, source: 'manual', modelKey: 'manual', renderText,
        }]);
      }
      for (const paintLayerDataUrl of ['data:image/png;base64,YQ==', 'data:image/png;base64,Yg==']) {
        result.current.patchAioManualImageEditState(pageId, { paintLayerDataUrl });
      }
    });
    expect(readText()).toBe('Second');
    expect(readPaint()).toBe('data:image/png;base64,Yg==');
    const undo = () => act(async () => { expect(await result.current.handleWorkspaceUndo()).toBe(true); });
    await undo();
    expect(readPaint()).toBe('data:image/png;base64,YQ==');
    await undo();
    expect(readPaint()).toBeNull();
    expect(readText()).toBe('Second');
    await undo();
    expect(readText()).toBe('First');
    await act(async () => { expect(await result.current.handleWorkspaceRedo()).toBe(true); });
    expect(readText()).toBe('Second');
    unmount();
    expect(useWorkspacePersistenceStore.getState().checkpointAioEdit).toBeUndefined();
  });
});

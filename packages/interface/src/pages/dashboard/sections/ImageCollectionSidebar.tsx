import React, { useMemo } from 'react';

import { useAuthContext } from '../../../contexts/AuthContext';
import DashboardLeftSidebar from '../../../components/dashboard/DashboardLeftSidebar';
import DuplicatePagesWarning from './DuplicatePagesWarning';
import { SIDEBAR_RESIZE_STEP } from '../../../constants/dashboard.constants';
import { getRotatedDims } from '../../../utils/dashboard.utils';
import { useAuthAccountProcessingStats } from '../hooks/auth-account';
import { useSidebarChapterSelection } from '../hooks/use-sidebar-chapter-selection';
import { focusSidebarPage } from '../hooks/useRegionFocusScroll';
import { useImageCollectionStore } from '../stores/image-collection-store';
import { useStatusStore } from '../stores/status-store';
import { useUiShellStore } from '../stores/ui-shell-store';

interface ImageCollectionSidebarProps {
  mobileSidebarOpen: boolean;
  isCompactViewport: boolean;
  desktopSidebarCollapsed: boolean;
  leftSidebarWidth: number;
  sidebarRef?: React.RefObject<HTMLElement | null>;
  desktopSidebarToggleRef: React.RefObject<HTMLButtonElement | null>;
  toggleDesktopSidebar: (animate: boolean) => void;
  startSidebarResize: (side: 'left' | 'right', clientX: number) => void;
  resetLeftSidebarWidth: () => void;
  resizeLeftSidebarBy: (delta: number) => void;

  getRootProps: (target?: 'sidebar') => Record<string, unknown>;
  getInputProps: () => Record<string, unknown>;
  isDragActive: boolean;

  invalidateAioPipelineHistory: () => void;
  rewindAioPipelineForImage: (imageId: string) => void;
  forwardAioPipelineForImage: (imageId: string) => void;

  removeImage: (imageId: string) => void;
}

export default function ImageCollectionSidebar({
  mobileSidebarOpen,
  isCompactViewport,
  desktopSidebarCollapsed,
  leftSidebarWidth,
  sidebarRef,
  desktopSidebarToggleRef,
  toggleDesktopSidebar,
  startSidebarResize,
  resetLeftSidebarWidth,
  resizeLeftSidebarBy,
  getRootProps,
  getInputProps,
  isDragActive,
  invalidateAioPipelineHistory,
  rewindAioPipelineForImage,
  forwardAioPipelineForImage,
  removeImage,
}: ImageCollectionSidebarProps) {
  const images = useImageCollectionStore((s) => s.images);
  const activeId = useImageCollectionStore((s) => s.activeId);
  const isExtractingUploads = useImageCollectionStore(
    (s) => s.isExtractingUploads,
  );
  const setImages = useImageCollectionStore((s) => s.setImages);
  const moveImage = useImageCollectionStore((s) => s.moveImage);
  const rotateImage = useImageCollectionStore((s) => s.rotateImage);
  const chapterSelection = useSidebarChapterSelection();
  const mode = useUiShellStore((s) => s.mode);
  const processing = useUiShellStore((s) => s.processing);
  const setStatusMessage = useStatusStore((s) => s.setStatusMessage);
  const { user: authUser } = useAuthContext();
  const { processingStats } = useAuthAccountProcessingStats({ authUser });

  const resolvedActiveId = useMemo(
    () =>
      (images.find((img) => img.id === activeId) ?? images[0] ?? null)?.id ??
      null,
    [activeId, images],
  );

  return (
    <>
      <DashboardLeftSidebar
        mobileSidebarOpen={mobileSidebarOpen}
        isCompactViewport={isCompactViewport}
        desktopSidebarCollapsed={desktopSidebarCollapsed}
        leftSidebarWidth={leftSidebarWidth}
        sidebarRef={sidebarRef}
        desktopSidebarToggleRef={desktopSidebarToggleRef}
        processingStats={processingStats}
        images={images}
        activeId={resolvedActiveId}
        mode={mode}
        processing={processing}
        isExtractingUploads={isExtractingUploads}
        getRootProps={getRootProps}
        getInputProps={getInputProps}
        isDragActive={isDragActive}
        setImages={setImages}
        setActiveId={focusSidebarPage}
        invalidateAioPipelineHistory={invalidateAioPipelineHistory}
        setStatusMessage={setStatusMessage}
        toggleDesktopSidebar={toggleDesktopSidebar}
        startSidebarResize={startSidebarResize}
        resetLeftSidebarWidth={resetLeftSidebarWidth}
        resizeLeftSidebarBy={resizeLeftSidebarBy}
        sidebarResizeStep={SIDEBAR_RESIZE_STEP}
        getRotatedDims={getRotatedDims}
        rewindAioPipelineForImage={rewindAioPipelineForImage}
        forwardAioPipelineForImage={forwardAioPipelineForImage}
        rotateImage={rotateImage}
        moveImage={moveImage}
        removeImage={removeImage}
        chapterSelection={chapterSelection}
      />
      <DuplicatePagesWarning />
    </>
  );
}

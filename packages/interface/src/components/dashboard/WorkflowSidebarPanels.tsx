
import type { ComponentProps } from 'react';
import StitchSidebarToolbox from './stitch/StitchSidebarToolbox';
import SplitterSidebarToolbox from './splitter/SplitterSidebarToolbox';

type StitchToolboxProps = ComponentProps<typeof StitchSidebarToolbox>;

interface WorkflowSidebarPanelsProps {
  mode: string;
  imagesCount: number;
  stitchLayoutMode: StitchToolboxProps['layoutMode'];
  setStitchLayoutMode: StitchToolboxProps['onLayoutModeChange'];
  stitchBatchStrategy: StitchToolboxProps['batchStrategy'];
  setStitchBatchStrategy: StitchToolboxProps['onBatchStrategyChange'];
  stitchBatchSize: number;
  setStitchBatchSize: (value: number) => void;
  stitchTargetPrimaryAxis: StitchToolboxProps['targetPrimaryAxis'];
  stitchTargetAxisLabel: string;
  setStitchTargetPrimaryAxis: StitchToolboxProps['onTargetPrimaryAxisChange'];
  stitchGap: number;
  setStitchGap: (value: number) => void;
  stitchAlignMode: StitchToolboxProps['alignMode'];
  setStitchAlignMode: StitchToolboxProps['onAlignModeChange'];
  stitchBackground: string;
  setStitchBackground: (value: string) => void;
  stitchSingleExportFormat: StitchToolboxProps['singleExportFormat'];
  setStitchSingleExportFormat: StitchToolboxProps['onSingleExportFormatChange'];
  stitchFileBaseName: string;
  setStitchFileBaseName: (value: string) => void;
  stitchSelectedBatchIndex: number;
  stitchBatchPlans: StitchToolboxProps['batchPlans'];
  moveLastToNext: () => void;
  pullFirstFromNext: () => void;
  resetPlanning: () => void;
  processing: boolean;
}

export default function WorkflowSidebarPanels({
  mode,
  imagesCount,
  stitchLayoutMode,
  setStitchLayoutMode,
  stitchBatchStrategy,
  setStitchBatchStrategy,
  stitchBatchSize,
  setStitchBatchSize,
  stitchTargetPrimaryAxis,
  stitchTargetAxisLabel,
  setStitchTargetPrimaryAxis,
  stitchGap,
  setStitchGap,
  stitchAlignMode,
  setStitchAlignMode,
  stitchBackground,
  setStitchBackground,
  stitchSingleExportFormat,
  setStitchSingleExportFormat,
  stitchFileBaseName,
  setStitchFileBaseName,
  stitchSelectedBatchIndex,
  stitchBatchPlans,
  moveLastToNext,
  pullFirstFromNext,
  resetPlanning,
  processing,
}: WorkflowSidebarPanelsProps) {
  if (mode === 'stitch') {
    return (
      <StitchSidebarToolbox
        imagesCount={imagesCount}
        layoutMode={stitchLayoutMode}
        onLayoutModeChange={setStitchLayoutMode}
        batchStrategy={stitchBatchStrategy}
        onBatchStrategyChange={setStitchBatchStrategy}
        batchSize={stitchBatchSize}
        onBatchSizeChange={setStitchBatchSize}
        targetPrimaryAxis={stitchTargetPrimaryAxis}
        targetAxisLabel={stitchTargetAxisLabel}
        onTargetPrimaryAxisChange={setStitchTargetPrimaryAxis}
        gap={stitchGap}
        onGapChange={setStitchGap}
        alignMode={stitchAlignMode}
        onAlignModeChange={setStitchAlignMode}
        background={stitchBackground}
        onBackgroundChange={setStitchBackground}
        singleExportFormat={stitchSingleExportFormat}
        onSingleExportFormatChange={setStitchSingleExportFormat}
        fileBaseName={stitchFileBaseName}
        onFileBaseNameChange={setStitchFileBaseName}
        selectedBatchIndex={stitchSelectedBatchIndex}
        batchPlans={stitchBatchPlans}
        onMoveLastToNext={moveLastToNext}
        onPullFirstFromNext={pullFirstFromNext}
        onResetPlanning={resetPlanning}
      />
    );
  }

  if (mode === 'split') {
    return (
      <SplitterSidebarToolbox
        imagesCount={imagesCount}
        processing={processing}
      />
    );
  }

  return null;
}

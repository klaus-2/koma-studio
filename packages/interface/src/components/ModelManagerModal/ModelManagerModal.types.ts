import type { ReactNode } from 'react';
import type {
  AioLocalModelStage,
  DiskSpaceInfo,
  ModelFilterState,
  ModelInstallState,
} from '../../models/types';

export interface ModelManagerModalProps {
  open: boolean;
  entries: Record<string, ModelInstallState>;
  diskSpace: DiskSpaceInfo | null;
  installedCount: number;
  totalCount: number;
  updatesCount: number;
  installedSizeBytes: number;
  checkingRemoteUpdates: boolean;
  lastRemoteCheckAt: number | null;
  defaultLanguageFilter: string;
  defaultTargetLanguage?: string;
  focusedModelId: string | null;
  selectedModelId: string;
  selectionStage: AioLocalModelStage;
  selectionStageLabel?: string;
  localStageFilter?: AioLocalModelStage | null;
  enableCloudCatalog?: boolean;
  initialSourceFilter?: ModelFilterState['source'];
  hideSourceToggle?: boolean;
  hideLanguageFilter?: boolean;
  hideStatusFilter?: boolean;
  hideFooter?: boolean;
  hideHeaderMeta?: boolean;
  freeProviderSection?: ReactNode;
  customProfilesSection?: ReactNode;
  batch: {
    active: boolean;
    total: number;
    completed: number;
    cancelled: boolean;
  };
  onClose: () => void;
  onSetLanguageFilter: (language: string) => void;
  onInstallModel: (modelId: string) => Promise<void>;
  onUpdateModel: (modelId: string) => Promise<void>;
  onUninstallModel: (modelId: string) => Promise<void>;
  onRetryModel: (modelId: string) => Promise<void>;
  onCancelModel: (modelId: string) => Promise<void>;
  onSelectModel: (modelKey: string) => void;
  onInstallAll: (modelIds?: string[]) => Promise<unknown>;
  onCancelAll: () => Promise<void>;
  onCheckUpdatesNow: () => Promise<void>;
}

export interface HardwareProfileBarProps {
  className?: string;
}

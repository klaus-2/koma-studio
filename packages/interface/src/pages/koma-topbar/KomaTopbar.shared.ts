import {
  BookOpen,
  Eraser,
  FileImage,
  FolderOpen,
  Image as ImageIcon,
  Languages,
  Layers,
  LayoutGrid,
  Maximize2,
  Scissors,
  ShieldCheck,
  Sparkles,
  Stamp,
  Type,
  Wand2,
  Wrench,
  Zap,
  type LucideIcon,
} from 'lucide-react';

import type { useI18n } from '../../i18n';
import type { ToolMode } from '../../types/dashboard.types';

export type { ToolMode };

type TranslateFn = ReturnType<typeof useI18n>['t'];

export type ViewMode = 'paginated' | 'long_strip';
export type DropdownId = 'production' | 'utils' | 'info' | 'download' | 'user' | null;
export type DownloadBundleFormat = 'pdf' | 'cbz' | 'cb7' | 'zip';
export type PsdCompression = 'rle' | 'zip' | 'raw';

export interface NavItem {
  mode: ToolMode;
  icon: LucideIcon;
  label: string;
  subtitle: string;
  tooltip: string;
  hasSubMode?: boolean;
}

export interface NavGroup {
  id: string;
  label: string;
  items: NavItem[];
  groupIcon: LucideIcon;
}

const UNDER_DEVELOPMENT_MODES: ToolMode[] = ['raw', 'proofreader'];

export function isModeUnderDevelopment(mode: ToolMode) {
  return UNDER_DEVELOPMENT_MODES.includes(mode);
}

export function cn(...classes: (string | false | null | undefined)[]) {
  return classes.filter(Boolean).join(' ');
}


export interface CreateNavGroupsOptions {
  readonly includeUnderDevelopment?: boolean;
}

export const createNavGroups = (
  t: TranslateFn,
  options?: CreateNavGroupsOptions,
): NavGroup[] => {
  const includeUnderDevelopment = options?.includeUnderDevelopment ?? true;
  const productionItems: NavItem[] = [
    {
      mode: 'cleaner',
      icon: Eraser,
      label: t('dashboard.nav.short.cleaner'),
      subtitle: t('dashboard.nav.subtitle.cleaner'),
      tooltip: t('dashboard.nav.tooltip.cleaner'),
    },
    {
      mode: 'typesetter',
      icon: Type,
      label: t('dashboard.mode.typesetter'),
      subtitle: t('dashboard.nav.subtitle.typesetter'),
      tooltip: t('dashboard.nav.tooltip.typesetter'),
      hasSubMode: true,
    },
    {
      mode: 'translator',
      icon: Languages,
      label: t('dashboard.mode.translator'),
      subtitle: t('dashboard.nav.subtitle.translator'),
      tooltip: t('dashboard.nav.tooltip.translator'),
    },
    ...(includeUnderDevelopment
      ? [
          {
            mode: 'raw' as const,
            icon: FileImage,
            label: t('dashboard.mode.raw'),
            subtitle: t('dashboard.nav.subtitle.raw'),
            tooltip: t('dashboard.nav.tooltip.raw'),
          },
          {
            mode: 'proofreader' as const,
            icon: ShieldCheck,
            label: t('dashboard.mode.proofreader'),
            subtitle: t('dashboard.nav.subtitle.proofreader'),
            tooltip: t('dashboard.nav.tooltip.proofreader'),
            hasSubMode: true,
          },
        ]
      : []),
  ];

  return [
    {
      id: 'main',
      label: t('dashboard.nav.group.main'),
      groupIcon: Layers,
      items: [
        {
          mode: 'aio',
          icon: Zap,
          label: t('dashboard.nav.short.aio'),
          subtitle: t('dashboard.nav.subtitle.aio'),
          tooltip: t('dashboard.nav.tooltip.aio'),
          hasSubMode: true,
        },
      ],
    },
    {
      id: 'production',
      label: t('dashboard.nav.group.production'),
      groupIcon: Wrench,
      items: productionItems,
    },
  {
    id: 'utils',
    label: t('dashboard.nav.group.utils'),
    groupIcon: Wand2,
    items: [
      {
        mode: 'stitch',
        icon: Maximize2,
        label: t('dashboard.mode.stitch'),
        subtitle: t('dashboard.nav.subtitle.stitch'),
        tooltip: t('dashboard.nav.tooltip.stitch'),
      },
      {
        mode: 'split',
        icon: Scissors,
        label: t('dashboard.mode.split'),
        subtitle: t('dashboard.nav.subtitle.split'),
        tooltip: t('dashboard.nav.tooltip.split'),
      },
      {
        mode: 'watermark',
        icon: Stamp,
        label: t('dashboard.mode.watermark'),
        subtitle: t('dashboard.nav.subtitle.watermark'),
        tooltip: t('dashboard.nav.tooltip.watermark'),
      },
      {
        mode: 'enhance',
        icon: Wand2,
        label: t('dashboard.nav.short.enhance'),
        subtitle: t('dashboard.nav.subtitle.enhance'),
        tooltip: t('dashboard.nav.tooltip.enhance'),
      },
      {
        mode: 'optimizer',
        icon: Sparkles,
        label: t('dashboard.mode.optimizer'),
        subtitle: t('dashboard.nav.subtitle.optimizer'),
        tooltip: t('dashboard.nav.tooltip.optimizer'),
      },
      {
        mode: 'blogger',
        icon: LayoutGrid,
        label: t('dashboard.mode.blogger'),
        subtitle: t('dashboard.nav.subtitle.blogger'),
        tooltip: t('dashboard.nav.tooltip.blogger'),
      },
      {
        mode: 'imgur',
        icon: ImageIcon,
        label: t('dashboard.mode.imgur'),
        subtitle: t('dashboard.nav.subtitle.imgur'),
        tooltip: t('dashboard.nav.tooltip.imgur'),
      },
    ],
  },
  {
    id: 'info',
    label: t('dashboard.nav.group.info'),
    groupIcon: BookOpen,
    items: [
      {
        mode: 'guides',
        icon: BookOpen,
        label: t('dashboard.mode.guides'),
        subtitle: t('dashboard.nav.subtitle.guides'),
        tooltip: t('dashboard.nav.tooltip.guides'),
      },
      {
        mode: 'resources',
        icon: FolderOpen,
        label: t('dashboard.mode.resources'),
        subtitle: t('dashboard.nav.subtitle.resources'),
        tooltip: t('dashboard.nav.tooltip.resources'),
      },
    ],
  },
];
};

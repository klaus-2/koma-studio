import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { publishPresetPreview } from '../../typography/presetPreviewSignal';
import type { TypographyStyleFolder, TypographyStylePreset } from '../../typography/types';

export interface FolderNode {
  folder: TypographyStyleFolder;
  children: FolderNode[];
  presets: TypographyStylePreset[];
}

export function buildFolderTree(
  folders: TypographyStyleFolder[],
  presets: TypographyStylePreset[],
): { roots: FolderNode[]; rootPresets: TypographyStylePreset[] } {
  const folderMap = new Map<string, FolderNode>();
  for (const folder of folders) folderMap.set(folder.id, { folder, children: [], presets: [] });
  const roots: FolderNode[] = [];
  for (const node of folderMap.values()) {
    const parentId = node.folder.parentId;
    if (parentId && folderMap.has(parentId)) folderMap.get(parentId)?.children.push(node);
    else roots.push(node);
  }
  roots.sort((a, b) => a.folder.order - b.folder.order || a.folder.name.localeCompare(b.folder.name));
  for (const node of folderMap.values()) {
    node.children.sort((a, b) => a.folder.order - b.folder.order || a.folder.name.localeCompare(b.folder.name));
  }
  const rootPresets: TypographyStylePreset[] = [];
  for (const preset of presets) {
    const folderId = preset.folderId;
    if (folderId && folderMap.has(folderId)) folderMap.get(folderId)?.presets.push(preset);
    else rootPresets.push(preset);
  }
  return { roots, rootPresets };
}

export function countPresetsInNode(node: FolderNode): number {
  return node.presets.length + node.children.reduce((sum, child) => sum + countPresetsInNode(child), 0);
}

export function useTypographerPresetBrowserController({
  presets,
  folders,
}: {
  presets: TypographyStylePreset[];
  folders: TypographyStyleFolder[];
}) {
  const [search, setSearch] = useState('');
  const [folderFilter, setFolderFilter] = useState<string | null>(null);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const popoutRef = useRef<HTMLDivElement | null>(null);

  const filteredPresets = useMemo(() => {
    let list = presets;
    if (search.trim()) {
      const query = search.trim().toLowerCase();
      list = list.filter((preset) => preset.name.toLowerCase().includes(query));
    }
    if (folderFilter !== null) {
      if (folderFilter === '__none__') {
        list = list.filter((preset) => !preset.folderId);
      } else {
        const descendants = new Set<string>([folderFilter]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const folder of folders) {
            if (folder.parentId && descendants.has(folder.parentId) && !descendants.has(folder.id)) {
              descendants.add(folder.id);
              changed = true;
            }
          }
        }
        list = list.filter((preset) => preset.folderId && descendants.has(preset.folderId));
      }
    }
    return list;
  }, [presets, search, folderFilter, folders]);

  const { roots, rootPresets } = useMemo(
    () => buildFolderTree(folders, filteredPresets),
    [folders, filteredPresets],
  );
  const isSearching = search.trim().length > 0 || folderFilter !== null;

  const toggleFolder = useCallback((folderId: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }, []);

  const previewPreset = useCallback((presetId: string | null) => {
    publishPresetPreview(presetId);
  }, []);

  useEffect(() => {
    if (!editingPresetId) return;
    const handler = (event: MouseEvent) => {
      if (popoutRef.current && !popoutRef.current.contains(event.target as Node)) {
        setEditingPresetId(null);
      }
    };
    const keyHandler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setEditingPresetId(null);
    };
    document.addEventListener('mousedown', handler);
    document.addEventListener('keydown', keyHandler);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('keydown', keyHandler);
    };
  }, [editingPresetId]);

  useEffect(() => () => publishPresetPreview(null), []);

  return {
    search,
    setSearch,
    folderFilter,
    setFolderFilter,
    expandedFolders,
    toggleFolder,
    editingPresetId,
    setEditingPresetId,
    popoutRef,
    filteredPresets,
    roots,
    rootPresets,
    isSearching,
    previewPreset,
  };
}

import { useMemo, useState } from 'react';
import type { ListSortOption } from '@/components/ListSortMenu';
import { readLocalStorage, writeLocalStorage } from '@/lib/browserStorage';
import {
  ALL_AREA_SORT_STORAGE_KEY, AREA_VIEW_MODE_STORAGE_KEY, GROUPED_AREA_SORT_STORAGE_KEY,
  getAreaViewModeForSort, getSortForAreaViewMode, isListSortOption, type AreaListViewMode,
} from './areaListView';

export function useAreaView(projectId: string | undefined, legacyKey: string, quickSort: ListSortOption | 'progress') {
  const viewKey = AREA_VIEW_MODE_STORAGE_KEY + ':' + (projectId ?? 'projects');
  const [choice, setChoice] = useState<{ key: string; mode: AreaListViewMode; sort: ListSortOption }>();
  const initial = useMemo(() => {
    const saved = readLocalStorage(legacyKey);
    const fallback = isListSortOption(saved) ? saved : saved === 'name' ? 'alphabetical'
      : quickSort === 'progress' ? 'issues' : quickSort;
    const legacyMode = readLocalStorage(AREA_VIEW_MODE_STORAGE_KEY) === 'all' ? 'all' : 'grouped';
    const legacySort = getSortForAreaViewMode(legacyMode, readLocalStorage(GROUPED_AREA_SORT_STORAGE_KEY),
      readLocalStorage(ALL_AREA_SORT_STORAGE_KEY), fallback);
    const preferred = readLocalStorage(viewKey);
    const mode = preferred === 'grouped' || preferred === 'type' || preferred === 'all'
      ? preferred : getAreaViewModeForSort(legacyMode, legacySort);
    const sort = readLocalStorage(viewKey + ':' + mode);
    return { mode, sort: isListSortOption(sort) ? sort : legacySort };
  }, [legacyKey, quickSort, viewKey]);
  const { mode: displayedAreaViewMode, sort: sortOption } = choice?.key === viewKey ? choice : initial;

  function handleSortChange(option: ListSortOption) {
    setChoice({ key: viewKey, mode: displayedAreaViewMode, sort: option });
    writeLocalStorage(viewKey, displayedAreaViewMode);
    writeLocalStorage(viewKey + ':' + displayedAreaViewMode, option);
  }

  function handleAreaViewChange(mode: AreaListViewMode) {
    if (mode === displayedAreaViewMode) return;
    const sort = readLocalStorage(viewKey + ':' + mode);
    const next = isListSortOption(sort) ? sort : mode === 'all' ? 'date-newest' : 'issues';
    writeLocalStorage(viewKey + ':' + displayedAreaViewMode, sortOption);
    writeLocalStorage(viewKey, mode);
    writeLocalStorage(viewKey + ':' + mode, next);
    setChoice({ key: viewKey, mode, sort: next });
  }

  return { viewKey, displayedAreaViewMode, sortOption, handleSortChange, handleAreaViewChange };
}

import type { ListSortOption } from '@/components/ListSortMenu';
import { compareAreaNames, getAreaGroupKey, type AreaGroupKey } from '@/lib/areas';
import type { Area } from '@/types';

export type AreaListViewMode = 'grouped' | 'type' | 'all';

export const AREA_VIEW_MODE_STORAGE_KEY = 'punchlist-area-view-mode';
export const GROUPED_AREA_SORT_STORAGE_KEY = 'punchlist-grouped-area-sort';
export const ALL_AREA_SORT_STORAGE_KEY = 'punchlist-all-area-sort';

export function shouldRenderAreaGroup(areaCount: number): boolean {
  return areaCount > 1;
}

export function hasRepeatedAreaGroups(areas: Area[]): boolean {
  const counts = new Map<AreaGroupKey, number>();
  for (const area of areas) {
    const key = getAreaGroupKey(area);
    const nextCount = (counts.get(key) ?? 0) + 1;
    if (shouldRenderAreaGroup(nextCount)) return true;
    counts.set(key, nextCount);
  }
  return false;
}

export function isListSortOption(value: string | null): value is ListSortOption {
  return value === 'issues' || value === 'issues-reverse' ||
    value === 'alphabetical' || value === 'alphabetical-reverse' ||
    isAreaDateSort(value);
}

export function isAreaDateSort(value: string | null): boolean {
  return value === 'date-newest' || value === 'date-oldest';
}

export function getAreaViewModeForSort(mode: AreaListViewMode, sort: ListSortOption): AreaListViewMode {
  return isAreaDateSort(sort) ? 'all' : mode;
}

export function getAreaUpdatedAt(area: Area): Date {
  return area.updatedAt instanceof Date && Number.isFinite(area.updatedAt.getTime())
    ? area.updatedAt
    : area.createdAt;
}

export function compareAreasByUpdatedAt(a: Area, b: Area, sort: 'date-newest' | 'date-oldest'): number {
  const direction = sort === 'date-newest' ? -1 : 1;
  const dateDifference = (getAreaUpdatedAt(a).getTime() - getAreaUpdatedAt(b).getTime()) * direction;
  return dateDifference || compareAreaNames(a, b);
}

export function getSortForAreaViewMode(
  mode: AreaListViewMode,
  savedGroupedSort: string | null,
  savedAllSort: string | null,
  fallbackGroupedSort: ListSortOption
): ListSortOption {
  if (mode === 'all') {
    return isListSortOption(savedAllSort) ? savedAllSort : 'date-newest';
  }
  return isListSortOption(savedGroupedSort) ? savedGroupedSort : fallbackGroupedSort;
}

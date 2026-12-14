'use client';

import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Square, SquareCheck, SquareMinus } from 'lucide-react';
import { readAreaReturnTarget } from '@/lib/areaReturnPosition';
import { readLocalStorage, writeLocalStorage } from '@/lib/browserStorage';
import { areaTypeLabel, resolveAreaTypeKey } from '@/lib/areas';
import { getAreaStats, type Area, type Project } from '@/types';
import { formatFloorLabel, getAreaFloor, groupAreasByFloor, type UnitFloorNumbering } from '@/lib/unitFloors';

type Props = {
  projectId?: string;
  unitFloorNumbering?: UnitFloorNumbering;
  projectLevelRange?: Pick<Project, 'facadeLevelStart' | 'facadeLevelEnd'> | null;
  areas: Area[];
  renderArea: (area: Area, nested?: boolean) => ReactNode;
  selectedAreaIds?: ReadonlySet<string>;
  onSelectAreas?: (areaIds: string[], selected: boolean) => void;
  showFloorSelection?: boolean;
  byType?: boolean;
  filtering?: boolean;
  metrics?: ReadonlyMap<string, { stats: ReturnType<typeof getAreaStats> }>;
};

type Group = {
  key: string;
  label: string;
  areas: Area[];
  children?: Group[];
};

function types(areas: Area[]): Group[] {
  const groups = new Map<string, Group>();
  for (const area of areas) {
    const type = resolveAreaTypeKey(area);
    const label = areaTypeLabel(area);
    const key = type === 'custom' ? 'custom:' + label.toLowerCase() : type;
    let group = groups.get(key);
    if (!group) {
      group = { key, label, areas: [] };
      groups.set(key, group);
    }
    group.areas.push(area);
  }
  return [...groups.values()].sort((a, b) =>
    Number(b.key === 'apartment_unit') - Number(a.key === 'apartment_unit') ||
    a.label.localeCompare(b.label, undefined, { numeric: true }));
}

function buildGroups(areas: Area[], byType: boolean, convention: Props['unitFloorNumbering'], range: Props['projectLevelRange']) {
  function floors(entries: Area[]) {
    return groupAreasByFloor(entries, convention, byType ? null : range).map(({ floor, areas }) => ({
      key: JSON.stringify(['floor', floor]), label: formatFloorLabel(floor), areas,
    }));
  }
  if (byType) return types(areas).map(group => ({ ...group, children: floors(group.areas) }));
  const assigned: Area[] = [];
  const other: Area[] = [];
  for (const area of areas) {
    if (resolveAreaTypeKey(area) === 'apartment_unit' || getAreaFloor(area, convention) !== null) assigned.push(area);
    else other.push(area);
  }
  const groups: Group[] = floors(assigned).map(group => ({ ...group, children: types(group.areas) }));
  if (other.length) groups.push({ key: 'other', label: 'Unassigned areas', areas: other, children: types(other) });
  return groups;
}

function readExpanded(key: string): string[] {
  try {
    const list = JSON.parse(readLocalStorage(key) ?? '[]');
    return Array.isArray(list) ? list.filter(item => typeof item === 'string') : [];
  } catch { return []; }
}

export default function AreaGroupList(props: Props) {
  const { projectId, byType = false, filtering, areas, unitFloorNumbering, projectLevelRange, renderArea,
    onSelectAreas, selectedAreaIds, showFloorSelection, metrics } = props;
  const id = useId();
  const storageKey = 'area-groups:' + JSON.stringify([projectId, byType]);
  const groups = useMemo(() => buildGroups(areas, byType, unitFloorNumbering, projectLevelRange),
    [areas, byType, unitFloorNumbering, projectLevelRange]);
  const [expanded, setExpanded] = useState(() => new Set(readExpanded(storageKey)));
  const [filterClosed, setFilterClosed] = useState(new Set<string>());
  const keys = useMemo(() => groups.flatMap(group => [
    group.key, ...(group.children ?? []).map(child => JSON.stringify([group.key, child.key])),
  ]), [groups]);
  const allClosed = groups.length > 0 && groups.every(group => !isOpen(group.key));

  function isOpen(key: string) {
    return filtering ? !filterClosed.has(key) : expanded.has(key);
  }

  useEffect(() => {
    if (!projectId) return;
    const target = readAreaReturnTarget(projectId);
    if (!target) return;
    const parent = groups.find(group => group.areas.some(area => area.id === target));
    if (!parent) return;
    const child = parent.children?.find(group => group.areas.some(area => area.id === target));
    const frame = requestAnimationFrame(() => setExpanded(current => {
      const next = new Set(current).add(parent.key);
      if (child) next.add(JSON.stringify([parent.key, child.key]));
      return next;
    }));
    return () => cancelAnimationFrame(frame);
  }, [projectId, groups]);

  useEffect(() => {
    window.dispatchEvent(new CustomEvent('punchlist-area-groups-state', { detail: { allCollapsed: allClosed } }));
    function toggle() {
      if (filtering) setFilterClosed(new Set(allClosed ? [] : keys));
      else {
        const next = allClosed ? keys : [];
        writeLocalStorage(storageKey, JSON.stringify(next));
        setExpanded(new Set(next));
      }
    }
    window.addEventListener('punchlist-toggle-area-groups', toggle);
    return () => window.removeEventListener('punchlist-toggle-area-groups', toggle);
  }, [allClosed, filtering, keys, storageKey]);

  function toggleGroup(key: string, open = !isOpen(key)) {
    const next = new Set(filtering ? filterClosed : expanded);
    if (filtering ? !open : open) next.add(key);
    else next.delete(key);
    if (filtering) setFilterClosed(next);
    else {
      writeLocalStorage(storageKey, JSON.stringify([...next]));
      setExpanded(next);
    }
  }

  function section(group: Group, parent?: Group) {
    const key = parent ? JSON.stringify([parent.key, group.key]) : group.key;
    const panel = id + '-' + encodeURIComponent(key);
    const open = isOpen(key);
    const entries = group.areas;
    const nested = Boolean(parent);
    const children = group.children ?? [];
    const split = children.length > 1 || (byType && children.length === 1 && children[0].label !== 'Floor not set');
    const issues: string[] = [];
    let issueCount = 0;
    let complete = 0;
    let selected = 0;
    for (const area of entries) {
      const stats = metrics?.get(area.id)?.stats ?? getAreaStats(area);
      if (stats.issues) issues.push(area.id);
      issueCount += stats.issues;
      if (area.isComplete) complete++;
      if (selectedAreaIds?.has(area.id)) selected++;
    }
    const allSelected = selected === entries.length;
    const Icon = allSelected ? SquareCheck : selected ? SquareMinus : Square;
    const Chevron = open ? ChevronDown : ChevronRight;
    const isFloor = byType ? nested : !nested && key !== 'other';
    const selectionName = isFloor ? 'areas on ' + group.label : group.label;
    const allIssues = issues.every(areaId => selectedAreaIds?.has(areaId));
    return (
      <section key={key} id={panel + '-section'} className={nested ? 'scroll-mt-20' : 'inspection-location-surface rounded-3xl scroll-mt-2'}>
        <div className={`flex items-center gap-1 rounded-2xl ${nested ? 'soft-control' : 'sticky top-0 z-10 inspection-location-surface'}`}>
          <button type="button" aria-expanded={open} aria-controls={panel}
            aria-label={group.label + ' ' + entries.length + (entries.length === 1 ? ' area' : ' areas')}
            onClick={() => toggleGroup(key)}
            className="flex min-h-12 min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left">
            <Chevron className="size-4 shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="block break-words text-sm font-semibold">{group.label}</span>
              {entries.length > 0 && <span className="block text-xs text-gray-600 dark:text-gray-300">
                {complete}/{entries.length} complete
                {issueCount > 0 && <span className="font-semibold text-orange-800 dark:text-orange-300"> · {issueCount} {issueCount === 1 ? 'issue' : 'issues'}</span>}
                {selected > 0 && <> · {selected} selected</>}
              </span>}
            </span>
            <span className="text-xs">{entries.length} {entries.length === 1 ? 'area' : 'areas'}</span>
          </button>
          {onSelectAreas && entries.length > 0 && (showFloorSelection || !isFloor) && (
            <button type="button" className="grid size-11 shrink-0 place-items-center"
              aria-label={'Select all ' + selectionName + (parent ? ' in ' + parent.label : '')}
              aria-pressed={allSelected ? true : selected ? 'mixed' : false}
              onClick={() => onSelectAreas(entries.map(area => area.id), !allSelected)}>
              <Icon className="size-5" />
            </button>
          )}
        </div>
        <div id={panel} hidden={!open}>
          {open && <div className={nested ? 'list-stack pt-2' : 'list-stack p-2'}>
            {onSelectAreas && issues.length > 0 && <button className="segmented-chip min-h-11" type="button"
              onClick={() => onSelectAreas(issues, !allIssues)}>
              {allIssues ? 'Deselect' : 'Select'} with issues ({issues.length})
            </button>}
            {!entries.length ? <p className="p-2 text-sm">No areas yet</p> :
              split ? children.map(child => section(child, group)) : entries.map(area => renderArea(area, true))}
          </div>}
        </div>
      </section>
    );
  }

  const issueIds = onSelectAreas ? areas.filter(area =>
    (metrics?.get(area.id)?.stats ?? getAreaStats(area)).issues > 0).map(area => area.id) : [];
  const selectedAll = onSelectAreas && areas.every(area => selectedAreaIds?.has(area.id));
  const selectedIssues = issueIds.every(areaId => selectedAreaIds?.has(areaId));
  return <div className="list-stack">
    {onSelectAreas && areas.length > 0 && <div className="flex flex-wrap gap-2">
      <button className="segmented-chip min-h-11" type="button"
        onClick={() => onSelectAreas(areas.map(area => area.id), !selectedAll)}>
        {selectedAll ? 'Deselect' : 'Select'} all visible ({areas.length})
      </button>
      {issueIds.length > 0 && <button className="segmented-chip min-h-11" type="button"
        onClick={() => onSelectAreas(issueIds, !selectedIssues)}>
        {selectedIssues ? 'Deselect' : 'Select'} with issues ({issueIds.length})
      </button>}
    </div>}
    {groups.length > 5 && <select aria-label={byType ? 'Jump to type' : 'Jump to floor'} className="field-shell min-h-11" value=""
      onChange={event => {
        const key = event.target.value;
        if (!key) return;
        toggleGroup(key, true);
        requestAnimationFrame(() => document.getElementById(id + '-' + encodeURIComponent(key) + '-section')?.scrollIntoView({ block: 'start' }));
      }}>
      <option value="">{byType ? 'Jump to type' : 'Jump to floor'}</option>
      {groups.map(group => <option key={group.key} value={group.key}>{group.label}</option>)}
    </select>}
    {groups.map(group => section(group))}
  </div>;
}

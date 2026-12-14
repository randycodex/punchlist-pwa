import type { Area, Project } from '@/types';
import { isApartmentArea } from '@/lib/areas';

const MAX_MANUAL_BATCH_FLOORS = 5_000;

export type UnitFloorNumbering = 'prefix' | 'last-two-digits' | 'manual';

export function parseUnitFloorNumbering(value: unknown): UnitFloorNumbering | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === 'prefix' || value === 'last-two-digits' || value === 'manual') return value;
  throw new Error('Invalid unit floor numbering convention.');
}

export function getUnitFloor(area: Pick<Area, 'areaNumber' | 'name' | 'unitFloor'>, convention: Project['unitFloorNumbering'] = 'prefix'): string | null {
  if (area.unitFloor?.trim()) return normalizeFloorLabel(area.unitFloor) ?? null;
  const number = (area.areaNumber || area.name.match(/^Unit\s*-\s*(.+?)\s*-\s*(?:EFF|[0-4]BR|Dorm)$/i)?.[1] || '').trim();
  if (convention === 'manual') return null;
  const match = convention === 'last-two-digits'
    ? number.match(/^(\d+)\d{2}$/)
    : number.match(/^(\d+)\s*-?\s*[a-z][a-z0-9-]*$/i);
  const floor = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(floor) ? String(floor) : null;
}

export function groupUnitsByFloor(areas: Area[], convention?: UnitFloorNumbering) {
  const floors = new Map<string | null, Area[]>();
  for (const area of areas) {
    const floor = getUnitFloor(area, convention);
    floors.set(floor, [...floors.get(floor) ?? [], area]);
  }
  return [...floors.entries()].sort(([a], [b]) => {
    if (a === null) return 1;
    if (b === null) return -1;
    return a.localeCompare(b, undefined, { numeric: true });
  }).map(([floor, units]) => ({ floor, units }));
}

export function normalizeFloorLabel(value?: string): string | undefined {
  const floor = value?.trim();
  if (!floor) return undefined;
  if (/^roof$/i.test(floor)) return 'Roof';
  const cellar = floor.match(/^cellar(?:\s+([1-9]\d*))?$/i);
  if (cellar) return `-${Number(cellar[1] ?? '1')}`;
  const number = floor.match(/^(?:floor|level)\s*(-?\d+)$/i)
    ?? floor.match(/^(-?\d+)(?:st|nd|rd|th)?(?:\s+(?:floor|level))?$/i);
  return number ? String(Number(number[1])) : floor;
}

export function formatFloorLabel(floor: string | null): string {
  if (floor === null) return 'Floor not set';
  if (floor === 'Roof') return 'Roof';
  const cellar = floor.match(/^-(?:0*)([1-9]\d*)$/);
  if (cellar) return cellar[1] === '1' ? 'Cellar' : `Cellar ${cellar[1]}`;
  return `Floor ${floor}`;
}

export function getAreaFloor(area: Area, convention?: UnitFloorNumbering): string | null {
  const assignedFloor = normalizeFloorLabel(area.unitFloor);
  if (assignedFloor) return assignedFloor;
  if (isApartmentArea(area)) return getUnitFloor(area, convention);
  const numberOrLabel = area.areaNumber?.trim() ?? '';
  return /^(?:(?:floor|level)\s*-?\d+|-?\d+(?:st|nd|rd|th)\s+(?:floor|level))$/i.test(numberOrLabel)
    ? normalizeFloorLabel(numberOrLabel) ?? null
    : null;
}

export function hasProjectFloorLevels(project?: Pick<Project, 'facadeLevelStart' | 'facadeLevelEnd'> | null): boolean {
  const { facadeLevelStart: start, facadeLevelEnd: end } = project ?? {};
  return typeof start === 'number' && Number.isInteger(start)
    && typeof end === 'number' && Number.isInteger(end);
}

function getNumberedFloorRange(first: number, last: number): string[] {
  const levels: string[] = [];
  const start = Math.min(first, last);
  const end = Math.max(first, last);
  for (let level = start; level <= end; level += 1) {
    if (level !== 0) levels.push(String(level));
  }
  return levels;
}

export function getProjectFloorLevels(project?: Pick<Project, 'facadeLevelStart' | 'facadeLevelEnd'> | null): string[] {
  if (!hasProjectFloorLevels(project)) return [];
  return [...getNumberedFloorRange(project!.facadeLevelStart!, project!.facadeLevelEnd!), 'Roof'];
}

export function groupAreasByFloor(
  areas: Area[],
  convention?: UnitFloorNumbering,
  project?: Pick<Project, 'facadeLevelStart' | 'facadeLevelEnd'> | null
): Array<{ floor: string | null; areas: Area[] }> {
  const floors = new Map<string | null, Area[]>();
  for (const floor of getProjectFloorLevels(project)) floors.set(floor, []);
  for (const area of areas) {
    const floor = getAreaFloor(area, convention);
    const group = floors.get(floor);
    if (group) group.push(area);
    else floors.set(floor, [area]);
  }
  return [...floors.entries()].sort(([a], [b]) => {
    if (a === null) return 1;
    if (b === null) return -1;
    if (a === 'Roof') return 1;
    if (b === 'Roof') return -1;
    return a.localeCompare(b, undefined, { numeric: true });
  }).map(([floor, floorAreas]) => ({ floor, areas: floorAreas }));
}

export function getProjectAreaFloors(project?: Project | null): string[] {
  if (!project) return [];
  const activeAreas = project.areas.filter((area) => !area.deletedAt);
  return groupAreasByFloor(activeAreas, project.unitFloorNumbering, project)
    .flatMap(({ floor }) => floor === null ? [] : [floor]);
}

export function parseAreaBatchFloors(input: string): { floors: string[]; error?: string } {
  const floors = new Set<string>();
  for (const entry of input.split(/[,\n]/)) {
    const label = entry.trim();
    if (!label) continue;
    if (label.length > 40) return { floors: [], error: 'Use floor labels of 40 characters or fewer.' };

    const range = label.match(/^(-?\d+)\s*[-–]\s*(-?\d+)$/);
    if (range) {
      const first = Number(range[1]);
      const last = Number(range[2]);
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || Math.abs(first - last) >= MAX_MANUAL_BATCH_FLOORS) {
        return { floors: [], error: 'Use whole-number ranges of up to 5,000 floors.' };
      }
      for (const floor of getNumberedFloorRange(first, last)) floors.add(floor);
    } else {
      floors.add(normalizeFloorLabel(label) ?? label);
    }
    if (floors.size > MAX_MANUAL_BATCH_FLOORS) return { floors: [], error: 'Enter up to 5,000 floors at a time.' };
  }
  return { floors: [...floors] };
}

export function hasFloorGroupedAreas(areas: Area[]): boolean {
  return areas.some((area) => isApartmentArea(area) || getAreaFloor(area) !== null);
}

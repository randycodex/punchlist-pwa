import type { Area, Project } from '@/types';
import { areaTypeLabel, compareAreaNames, isApartmentArea } from '@/lib/areas';
import { getAreaFloor, getUnitFloor } from '@/lib/unitFloors';

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export function comparePdfAreas(a: Area, b: Area, convention?: Project['unitFloorNumbering']): number {
  const floor = (area: Area) => getAreaFloor(area, convention)
    ?? area.facadeLevel?.trim()
    ?? getUnitFloor({ name: '', areaNumber: area.name }, convention);
  const floorA = floor(a);
  const floorB = floor(b);
  if (floorA !== floorB) {
    if (floorA == null) return 1;
    if (floorB == null) return -1;
    if (floorA === 'Roof') return 1;
    if (floorB === 'Roof') return -1;
    const order = collator.compare(floorA.replace(/^Level\s*/i, ''), floorB.replace(/^Level\s*/i, ''));
    if (order !== 0) return order;
  }
  return Number(isApartmentArea(b)) - Number(isApartmentArea(a))
    || collator.compare(areaTypeLabel(a), areaTypeLabel(b))
    || collator.compare(a.areaNumber?.trim() || a.name, b.areaNumber?.trim() || b.name)
    || compareAreaNames(a, b);
}

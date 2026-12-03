import { describe, expect, it } from 'vitest';
import { createArea } from '@/lib/db';
import { compareAreaNames, getAreaGroupKey } from '@/lib/areas';
import { applyTemplateToArea } from '@/lib/template';
import { getAreaStats } from '@/types';
import { getNextListSortOption } from '@/components/ListSortMenu';
import {
  compareAreasByUpdatedAt,
  getAreaUpdatedAt,
  getAreaViewModeForSort,
  getSortForAreaViewMode,
  hasRepeatedAreaGroups,
  shouldRenderAreaGroup,
} from '@/features/projects/areaListView';

describe('area list and checklist enhancements', () => {
  it('groups units, facades, and every remaining area type independently', () => {
    expect(getAreaGroupKey(createArea('project-1', 'Unit 1A', 0, { areaTypeKey: 'apartment_unit' }))).toBe('units');
    expect(getAreaGroupKey(createArea('project-1', 'North Facade', 1, { areaTypeKey: 'facade' }))).toBe('facades');
    expect(getAreaGroupKey(createArea('project-1', 'Lobby', 2, { areaTypeKey: 'lobby' }))).toBe('type:lobby');
    expect(getAreaGroupKey(createArea('project-1', 'ATS', 3, { areaTypeKey: 'ats' }))).toBe('type:ats');
    expect(getAreaGroupKey(createArea('project-1', 'Corridor', 4, { areaTypeKey: 'corridor' }))).toBe('type:corridor');
  });

  it('renders a group header only when an area type has multiple entries', () => {
    expect(shouldRenderAreaGroup(0)).toBe(false);
    expect(shouldRenderAreaGroup(1)).toBe(false);
    expect(shouldRenderAreaGroup(2)).toBe(true);
  });

  it('detects whether a project contains repeated area groups', () => {
    expect(hasRepeatedAreaGroups([
      createArea('project-1', 'Lobby', 0, { areaTypeKey: 'lobby' }),
      createArea('project-1', 'Corridor', 1, { areaTypeKey: 'corridor' }),
    ])).toBe(false);
    expect(hasRepeatedAreaGroups([
      createArea('project-1', 'Lobby A', 0, { areaTypeKey: 'lobby' }),
      createArea('project-1', 'Lobby B', 1, { areaTypeKey: 'lobby' }),
    ])).toBe(true);
  });

  it('counts a non-empty general note as an issue', () => {
    const area = createArea('project-1', 'Unit 1A', 0, { areaTypeKey: 'apartment_unit' });
    area.notes = 'Repair the damaged wall finish.';

    expect(getAreaStats(area)).toEqual({ total: 1, ok: 0, issues: 1 });
  });

  it('adds Wall to bedrooms and Ceiling to kitchens', () => {
    const area = createArea('project-1', 'Unit 1A', 0, {
      areaTypeKey: 'apartment_unit',
      unitType: '1BR',
    });
    applyTemplateToArea(area);

    const bedroom = area.locations.find((location) => location.name === 'Bedroom');
    const kitchen = area.locations.find((location) => location.name === 'Kitchen');

    expect(bedroom?.items.some((item) => item.name === 'Wall')).toBe(true);
    expect(kitchen?.items.some((item) => item.name === 'Ceiling')).toBe(true);
  });

  it('uses the efficiency checklist for 0BR units', () => {
    const efficiency = createArea('project-1', 'Unit - 1A - EFF', 0, {
      areaTypeKey: 'apartment_unit',
      unitType: 'EFF',
    });
    const zeroBedroom = createArea('project-1', 'Unit - 1B - 0BR', 1, {
      areaTypeKey: 'apartment_unit',
      unitType: '0BR',
    });

    applyTemplateToArea(efficiency);
    applyTemplateToArea(zeroBedroom);

    expect(zeroBedroom.locations.map((location) => location.name)).toEqual(
      efficiency.locations.map((location) => location.name)
    );
    expect(zeroBedroom.locations.some((location) => location.name === 'Living/Bedroom')).toBe(true);
  });

  it('uses the efficiency layout without a bathroom or kitchen for Dorm units', () => {
    const area = createArea('project-1', 'Unit - D1 - Dorm', 0, {
      areaTypeKey: 'apartment_unit',
      unitType: 'Dorm',
    });

    applyTemplateToArea(area);

    expect(area.locations.map((location) => location.name)).toEqual([
      'Entry / Foyer',
      'Closets',
      'Living/Bedroom',
    ]);
  });

  it('adds Bedroom 4 to 4BR units', () => {
    const area = createArea('project-1', 'Unit - 1A - 4BR', 0, {
      areaTypeKey: 'apartment_unit',
      unitType: '4BR',
    });

    applyTemplateToArea(area);

    expect(area.locations.filter((location) => /^Bedroom \d+$/.test(location.name)).map((location) => location.name)).toEqual([
      'Bedroom 1',
      'Bedroom 2',
      'Bedroom 3',
      'Bedroom 4',
    ]);
  });

  it('reverses every sort group when its selected button is tapped again', () => {
    expect(getNextListSortOption('issues', 'issues')).toBe('issues-reverse');
    expect(getNextListSortOption('issues-reverse', 'issues')).toBe('issues');
    expect(getNextListSortOption('alphabetical', 'alphabetical')).toBe('alphabetical-reverse');
    expect(getNextListSortOption('alphabetical-reverse', 'alphabetical')).toBe('alphabetical');
    expect(getNextListSortOption('date-newest', 'date')).toBe('date-oldest');
    expect(getNextListSortOption('date-oldest', 'date')).toBe('date-newest');
  });

  it('defaults the flat area view to newest updates and remembers each view sort', () => {
    expect(getSortForAreaViewMode('all', null, null, 'issues')).toBe('date-newest');
    expect(getSortForAreaViewMode('all', null, 'date-oldest', 'issues')).toBe('date-oldest');
    expect(getSortForAreaViewMode('all', 'issues', 'alphabetical-reverse', 'issues')).toBe('alphabetical-reverse');
    expect(getSortForAreaViewMode('grouped', 'issues-reverse', 'date-oldest', 'alphabetical')).toBe('issues-reverse');
    expect(getSortForAreaViewMode('grouped', null, 'date-oldest', 'alphabetical')).toBe('alphabetical');
  });

  it('shows one list for either date direction while retaining grouping for other sorts', () => {
    expect(getAreaViewModeForSort('grouped', 'date-newest')).toBe('all');
    expect(getAreaViewModeForSort('grouped', 'date-oldest')).toBe('all');
    expect(getAreaViewModeForSort('grouped', 'alphabetical')).toBe('grouped');
    expect(getAreaViewModeForSort('all', 'issues')).toBe('all');
  });

  it('sorts across floors and area types by the full update timestamp', () => {
    const lowerUnit = createArea('project-1', 'Unit 2A', 0, { areaTypeKey: 'apartment_unit', areaNumber: '2A' });
    const upperUnit = createArea('project-1', 'Unit 10A', 1, { areaTypeKey: 'apartment_unit', areaNumber: '10A' });
    const facade = createArea('project-1', 'North Facade', 2, { areaTypeKey: 'facade' });
    lowerUnit.createdAt = new Date('2026-12-01T09:00:00Z');
    lowerUnit.updatedAt = new Date('2026-12-02T10:00:00Z');
    upperUnit.createdAt = new Date('2026-11-30T09:00:00Z');
    upperUnit.updatedAt = new Date('2026-12-03T10:00:00Z');
    facade.createdAt = new Date('2026-11-29T09:00:00Z');
    facade.updatedAt = new Date('2026-12-03T11:00:00Z');
    const areas = [lowerUnit, upperUnit, facade];

    expect([...areas].sort((a, b) => compareAreasByUpdatedAt(a, b, 'date-newest'))).toEqual([facade, upperUnit, lowerUnit]);
    expect([...areas].sort((a, b) => compareAreasByUpdatedAt(a, b, 'date-oldest'))).toEqual([lowerUnit, upperUnit, facade]);
  });

  it('uses the creation timestamp when an area has no valid update timestamp', () => {
    const area = createArea('project-1', 'Old Lobby', 0);
    area.updatedAt = new Date(NaN);

    expect(getAreaUpdatedAt(area)).toBe(area.createdAt);
  });

  it('sorts grouped units by their displayed unit number', () => {
    const units = [
      { areaNumber: '14A', unitType: '2BR' as const },
      { areaNumber: '14G', unitType: '3BR' as const },
      { areaNumber: '14B', unitType: '3BR' as const },
      { areaNumber: '14D', unitType: '3BR' as const },
      { areaNumber: '14H', unitType: 'EFF' as const },
    ].map((unit, index) => createArea('project-1', `Apartment / Unit - ${unit.unitType}`, index, {
      areaTypeKey: 'apartment_unit',
      areaNumber: unit.areaNumber,
      unitType: unit.unitType,
    }));

    expect(units.sort(compareAreaNames).map((area) => area.areaNumber)).toEqual([
      '14A',
      '14B',
      '14D',
      '14G',
      '14H',
    ]);
  });
});

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import AreaGroupList from '@/features/projects/AreaGroupList';
import { createArea, createProject } from '@/lib/db';

describe('project floor groups', () => {
  it('shows a non-unit area on its floor and an empty Roof above the selected levels', () => {
    const project = createProject('Tower');
    project.facadeLevelStart = 1;
    project.facadeLevelEnd = 3;
    const corridor = createArea(project.id, 'Corridor 3rd Floor', 0, {
      areaTypeKey: 'corridor',
      areaNumber: '3rd Floor',
    });
    const markup = renderToStaticMarkup(createElement(AreaGroupList, {
      areas: [corridor],
      projectLevelRange: project,
      renderArea: (area, nested) => createElement('span', { key: area.id, 'data-nested': nested ? 'true' : 'false' }, area.name),
    }));

    expect(markup.indexOf('Floor 3')).toBeGreaterThan(markup.indexOf('Floor 2'));
    expect(markup.indexOf('Roof')).toBeGreaterThan(markup.indexOf('Floor 3'));
    expect(markup).toContain('Corridor 3rd Floor');
    expect(markup).toContain('data-nested="true"');
    expect(markup).toContain('inspection-location-surface');
    expect(markup).toContain('0 areas');
    expect(markup.match(/Corridor 3rd Floor/g)).toHaveLength(1);

    const emptyProjectMarkup = renderToStaticMarkup(createElement(AreaGroupList, {
      areas: [],
      projectLevelRange: project,
      renderArea: (area) => createElement('span', { key: area.id }, area.name),
    }));
    expect(emptyProjectMarkup).toContain('Roof');
    expect(emptyProjectMarkup).toContain('No areas yet');
  });
  it('labels negative project levels as cellars', () => {
    const project = createProject('Tower');
    project.facadeLevelStart = -2;
    project.facadeLevelEnd = -1;
    const markup = renderToStaticMarkup(createElement(AreaGroupList, {
      areas: [],
      projectLevelRange: project,
      renderArea: (area) => createElement('span', { key: area.id }, area.name),
    }));

    expect(markup).toContain('Cellar 2');
    expect(markup).toContain('>Cellar</span>');
    expect(markup).not.toContain('Floor -');
  });

  it('groups areas by type within each floor and preserves their order within the type', () => {
    const project = createProject('Tower');
    const rooms = [
      ['Refuse West', 'refuse', '2'],
      ['Janitor South', undefined, '2'],
      ['Unit 2B', 'apartment_unit', '2'],
      ['Janitor North', 'janitor', '2'],
      ['Main Corridor', 'corridor', '2'],
      ['Unit 3A', 'apartment_unit', '3'],
      ['Unit 2A', 'apartment_unit', '2'],
      ['Refuse East', 'refuse', '2'],
    ] as const;
    const areas = rooms.map(([name, areaTypeKey, unitFloor], index) => ({
      ...createArea(project.id, name, index, { areaTypeKey }),
      unitFloor,
    }));
    const markup = renderToStaticMarkup(createElement(AreaGroupList, {
      areas,
      renderArea: (area) => createElement('span', { key: area.id }, area.name),
    }));

    const typeSections = [...markup.matchAll(/<h2[^>]*>([^<]+)<\/h2><div class="list-stack">(.*?)<\/div><\/section>/g)]
      .map(([, label, cards]) => [label, [...cards.matchAll(/<span>([^<]+)<\/span>/g)].map(([, name]) => name)]);
    expect(typeSections).toEqual([
      ['Units', ['Unit 2B', 'Unit 2A']],
      ['Corridor', ['Main Corridor']],
      ['Janitor', ['Janitor South', 'Janitor North']],
      ['Refuse', ['Refuse West', 'Refuse East']],
    ]);
    expect(markup).toContain('Unit 3A');
  });

  it('shows floor selection before the area count, with a mixed state for partially selected floors', () => {
    const project = createProject('Tower');
    project.facadeLevelStart = 10;
    project.facadeLevelEnd = 12;
    const areas = ['10A', '10B', '11A'].map((name, index) => createArea(project.id, name, index, {
      areaTypeKey: 'apartment_unit',
      areaNumber: name,
    }));
    const props = {
      areas,
      projectLevelRange: project,
      selectedAreaIds: new Set([areas[0].id, areas[2].id]),
      onSelectAreas: () => {},
      renderArea: (area: (typeof areas)[number]) => createElement('span', { key: area.id }, area.name),
    };

    const markup = renderToStaticMarkup(createElement(AreaGroupList, { ...props, showFloorSelection: true }));
    expect(markup).toMatch(/aria-label="Select all areas on Floor 10" aria-pressed="mixed"[^>]*>.*?<\/button><span[^>]*>2 areas<\/span>/);
    expect(markup).toContain('aria-label="Select all areas on Floor 11" aria-pressed="true"');
    expect(markup).not.toContain('aria-label="Select all areas on Floor 12"');
    expect(renderToStaticMarkup(createElement(AreaGroupList, props))).not.toContain('Select all areas on Floor');
  });
});

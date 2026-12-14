import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateProjectPDF } from '@/lib/pdfExport';
import {
  createProject, createArea, createLocation, createItem, createCheckpoint, createPhotoAttachment,
} from '@/lib/db';

beforeEach(() => {
  vi.stubGlobal('window', { Image: class {
    width = 480;
    height = 270;
    onload!: () => void;
    set src(value: string) {
      if (value === 'portrait') this.height = 720;
      this.onload();
    }
  } });
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }) });
});
afterEach(() => vi.unstubAllGlobals());

function inspection() {
  const project = createProject('Inspection');
  const area = createArea(project.id, 'Janitor 201', 0);
  project.areas.push(area);
  for (const name of ['Entry', 'Corridor']) {
    const room = createLocation(area.id, name, 0);
    const item = createItem(room.id, 'Wall finish', 0);
    area.locations.push(room);
    room.items.push(item);
    for (const [i, title] of ['Paint finish', 'Trim alignment', 'Sealant'].entries()) {
      const check = createCheckpoint(item.id, title, i);
      check.status = 'needsReview';
      check.issueState = 'open';
      check.comments = 'Touch up finish near entrance.';
      check.photos = Array.from({ length: [2, 0, 1][i] }, () => createPhotoAttachment(check.id, 'landscape'));
      item.checkpoints.push(check);
    }
  }
  return project;
}

async function pages(project: ReturnType<typeof inspection>) {
  const blob = await generateProjectPDF(project);
  const pdf = new TextDecoder().decode(await blob.arrayBuffer());
  return pdf.split('/Type /Page\n').slice(1);
}

it('uses the room below the summary and keeps landscape photos compact', async () => {
  const result = await pages(inspection());
  expect(result).toHaveLength(2);
  expect(result[0]).toContain('(P1) Tj');
  expect(result[0]).toContain('(P3) Tj');
  expect(result[1]).toContain('(Corridor) Tj');
  expect(result[1]).toContain('(P6) Tj');
});

it('reserves the tallest image in a mixed row and repeats context after a break', async () => {
  const project = inspection();
  const check = project.areas[0].locations[0].items[0].checkpoints[0];
  check.photos.push(...Array.from({ length: 8 }, () => createPhotoAttachment(check.id, 'portrait')));
  const result = await pages(project);
  const continuation = result.find(page => page.includes('(P10) Tj'));
  expect(continuation).toContain('(Entry) Tj');
  expect(continuation).toContain('(Wall finish) Tj');
  expect(continuation).toContain('(Paint finish) Tj');
  expect(result[0]).not.toContain('(P10) Tj');
});

it('previews long comments and prints their complete text once in the details', async () => {
  const project = inspection();
  project.areas[0].locations[0].items[0].checkpoints[0].comments = 'StartNote ' + 'Long comment. '.repeat(600) + 'EndNote';
  const result = await pages(project);
  const text = result.join('');
  expect(result.length).toBeGreaterThan(2);
  expect(text.match(/StartNote/g)).toHaveLength(2);
  expect(text.match(/EndNote/g)).toHaveLength(1);
  expect(text.match(/comment\./g)?.length).toBeGreaterThanOrEqual(600);
  expect(result[0]).toContain('see full note in details');
});

it('starts each area on a new page and retains the combined summary and signature fields', async () => {
  const project = inspection();
  const other = inspection().areas[0];
  other.projectId = project.id;
  other.name = 'Refuse 201';
  project.areas.push(other);
  const result = await pages(project);
  expect(result).toHaveLength(5);
  expect(result[0]).toContain('Selected Areas Summary');
  expect(result[0]).toContain('(Signature) Tj');
  expect(result[1]).toContain('(Janitor 201) Tj');
  expect(result[3]).toContain('(Refuse 201) Tj');
  expect(result[3]).toContain('(Signature) Tj');
});

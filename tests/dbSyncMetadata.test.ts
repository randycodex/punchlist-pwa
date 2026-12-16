import { beforeEach, describe, expect, it } from 'vitest';
import {
  appendDownloadedAreas,
  captureLocalProjectSaveToken,
  recordPendingSharedAreaSyncFailure,
  createArea,
  createCheckpoint,
  createItem,
  createLocation,
  createPhotoAttachment,
  createProject,
  deleteProject,
  getDurablePendingSyncState,
  getProject,
  getProjectForArea,
  getProjectMetadata,
  getPendingSharedAreaSyncsForProject,
  acknowledgePendingBackupRevisions,
  capturePendingBackupRevisions,
  saveProject,
  saveReconnectedProject,
  saveProjectArea,
  saveProjectAreaMetadataOnly,
  saveProjectMetadataOnly,
  saveProjectPreserveTimestamps,
} from '@/lib/db';

async function getRawCheckpointMedia(projectId: string, checkpointId: string) {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('punchlist-db');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<{ photos: Array<{ imageData: unknown; thumbnail?: unknown }> } | undefined>(
      (resolve, reject) => {
        const transaction = database.transaction('checkpointMedia', 'readonly');
        const request = transaction.objectStore('checkpointMedia').get([projectId, checkpointId]);
        request.onsuccess = () => resolve(request.result as { photos: Array<{ imageData: unknown; thumbnail?: unknown }> } | undefined);
        request.onerror = () => reject(request.error);
      }
    );
  } finally {
    database.close();
  }
}

beforeEach(async () => {
  await acknowledgePendingBackupRevisions(await capturePendingBackupRevisions());
});

describe('durable IndexedDB sync metadata', () => {
  it('adds missing team areas without replacing a blocked edit or its photo, including on retry', async () => {
    const project = createProject('Team');
    project.sharedProjectId = 'shared';
    project.sharedSnapshotPublishedAt = new Date();
    const unit = createArea(project.id, '12A', 0);
    unit.notes = 'Phone edit';
    const room = createLocation(unit.id, 'Kitchen', 0);
    const item = createItem(room.id, 'Wall', 0);
    const checkpoint = createCheckpoint(item.id, 'Paint', 0);
    checkpoint.photos.push(createPhotoAttachment(checkpoint.id, 'local-photo'));
    item.checkpoints.push(checkpoint);
    room.items.push(item);
    unit.locations.push(room);
    project.areas.push(unit);
    await saveProject(project, [unit.id]);
    const [queued] = await getPendingSharedAreaSyncsForProject(project.id);
    await recordPendingSharedAreaSyncFailure(queued.key, queued.clientId, 'Needs review', true);
    const before = await getPendingSharedAreaSyncsForProject(project.id);
    const token = await captureLocalProjectSaveToken(project.id);
    const additions = [
      { area: { ...unit, notes: 'Team edit', locations: [] }, drawings: [] },
      { area: createArea(project.id, 'Refuse', 1), drawings: [] },
      { area: createArea(project.id, 'Janitor', 2), drawings: [] },
    ];
    expect(await appendDownloadedAreas(project, additions, token)).toBe(2);
    await expect(appendDownloadedAreas(project, additions, token)).rejects.toThrow('Local work changed');
    expect(await appendDownloadedAreas(project, additions, await captureLocalProjectSaveToken(project.id))).toBe(0);
    const saved = (await getProject(project.id))!;
    expect(saved.areas.map(area => area.name)).toEqual(['12A', 'Refuse', 'Janitor']);
    expect(saved.areas[0].notes).toBe('Phone edit');
    expect(saved.areas[0].locations[0].items[0].checkpoints[0].photos[0].imageData).toBe('local-photo');
    expect(await getPendingSharedAreaSyncsForProject(project.id)).toEqual(before);
    expect(saved.sharedSnapshotPublishedAt).toEqual(project.sharedSnapshotPublishedAt);
    await deleteProject(project.id);
  });

  it.each(['metadata', 'full'])('rolls back the %s save if a later area cannot be queued', async mode => {
    const project = createProject('Batch');
    project.sharedProjectId = 'shared';
    project.sharedSnapshotPublishedAt = new Date();
    await saveProject(project);
    project.areas = ['Janitor', 'Refuse'].map((name, i) => createArea(project.id, name, i));
    const areaIds = project.areas.map(a => a.id);
    const save = () => mode === 'full' ? saveProject(project, areaIds) : saveProjectMetadataOnly(project, { areaIds });
    project.areas[1].sharedPublishedAt = new Date(NaN);
    await expect(save()).rejects.toThrow();
    expect((await getProjectMetadata(project.id))?.areas).toHaveLength(0);
    expect(await getPendingSharedAreaSyncsForProject(project.id)).toHaveLength(0);
    project.areas[1].sharedPublishedAt = new Date();
    await save();
    const queued = await getPendingSharedAreaSyncsForProject(project.id);
    expect(queued.map(row => row.areaId).sort()).toEqual(areaIds.sort());
    expect(queued.every(row => row.lightweight)).toBe(true);
  });

  it('keeps pending work when reconnecting would lose a room', async () => {
    const project = createProject('Reconnect');
    project.sharedProjectId = 'old';
    project.sharedSnapshotPublishedAt = new Date();
    const area = createArea(project.id, 'Janitor', 0);
    project.areas.push(area);
    const ids = new Set([area.id]);
    await saveProject(project, ids);
    const source = (await getProjectMetadata(project.id))!;
    const next = { ...source, sharedProjectId: 'new' };
    await expect(saveReconnectedProject({ ...next, areas: [] }, source, ids, false)).rejects.toThrow();
    expect((await getProjectMetadata(project.id))?.sharedProjectId).toBe('old');
    expect((await getPendingSharedAreaSyncsForProject(project.id))[0].sharedProjectId).toBe('old');
    await saveReconnectedProject(next, source, ids, false);
    expect((await getPendingSharedAreaSyncsForProject(project.id))[0].sharedProjectId).toBe('new');
  });

  it('atomically marks locally saved projects as pending', async () => {
    const project = createProject('Durable project');
    await saveProject(project);

    expect(await getDurablePendingSyncState()).toEqual({
      projectIds: [project.id],
      fullSyncNeeded: false,
    });
  });

  it('does not mark remote or metadata reconciliation writes as local changes', async () => {
    const project = createProject('Remote project');
    await saveProjectPreserveTimestamps(project);
    await saveProjectMetadataOnly(project, { touch: false });

    expect(await getDurablePendingSyncState()).toEqual({
      projectIds: [],
      fullSyncNeeded: false,
    });
  });

  it('records hard deletion as requiring a full sync', async () => {
    const project = createProject('Deleted project');
    await saveProjectPreserveTimestamps(project);
    await deleteProject(project.id);

    expect(await getDurablePendingSyncState()).toEqual({
      projectIds: [],
      fullSyncNeeded: true,
    });
  });

  it('keeps thumbnails with media while leaving project metadata lightweight', async () => {
    const project = createProject('Media project');
    const area = createArea(project.id, 'Apartment 1A', 0);
    const location = createLocation(area.id, 'Living Room', 0);
    const item = createItem(location.id, 'Walls', 0);
    const checkpoint = createCheckpoint(item.id, 'Finish', 0);
    checkpoint.photos.push(
      createPhotoAttachment(
        checkpoint.id,
        'data:image/jpeg;base64,b3JpZ2luYWw=',
        'data:image/jpeg;base64,dGh1bWI='
      )
    );
    item.checkpoints.push(checkpoint);
    location.items.push(item);
    area.locations.push(location);
    project.areas.push(area);

    await saveProject(project);

    const storedMedia = await getRawCheckpointMedia(project.id, checkpoint.id);
    const hydrated = await getProject(project.id);
    const metadata = await getProjectMetadata(project.id);
    expect(storedMedia?.photos[0].imageData).toBeInstanceOf(Blob);
    expect(storedMedia?.photos[0].thumbnail).toBeInstanceOf(Blob);
    expect(hydrated?.areas[0].locations[0].items[0].checkpoints[0].photos[0]).toMatchObject({
      imageData: 'data:image/jpeg;base64,b3JpZ2luYWw=',
      thumbnail: 'data:image/jpeg;base64,dGh1bWI=',
    });
    expect(metadata?.areas[0].locations[0].items[0].checkpoints[0].photos[0]).toMatchObject({
      imageData: '',
      thumbnail: undefined,
    });
  });

  it('updates one area without rewriting or dropping media from other areas', async () => {
    const project = createProject('Incremental project');
    for (const [index, areaName] of ['Apartment 1A', 'Apartment 1B'].entries()) {
      const area = createArea(project.id, areaName, index);
      const location = createLocation(area.id, 'Living Room', 0);
      const item = createItem(location.id, 'Walls', 0);
      const checkpoint = createCheckpoint(item.id, 'Finish', 0);
      checkpoint.photos.push(createPhotoAttachment(checkpoint.id, `photo-${index}`, `thumb-${index}`));
      item.checkpoints.push(checkpoint);
      location.items.push(item);
      area.locations.push(location);
      project.areas.push(area);
    }
    await saveProject(project);
    await acknowledgePendingBackupRevisions(await capturePendingBackupRevisions());

    const firstCheckpoint = project.areas[0].locations[0].items[0].checkpoints[0];
    firstCheckpoint.comments = 'Updated only in the first area';
    firstCheckpoint.updatedAt = new Date('2026-01-02T00:00:00.000Z');
    await saveProjectAreaMetadataOnly(project, project.areas[0].id);

    const restored = await getProject(project.id);
    const firstAreaOnly = await getProjectForArea(project.id, project.areas[0].id);
    expect(restored?.areas[0].locations[0].items[0].checkpoints[0].comments).toBe(
      'Updated only in the first area'
    );
    expect(restored?.areas[0].locations[0].items[0].checkpoints[0].photos[0].imageData).toBe('photo-0');
    expect(restored?.areas[1].locations[0].items[0].checkpoints[0].photos[0].imageData).toBe('photo-1');
    expect(firstAreaOnly?.areas[0].locations[0].items[0].checkpoints[0].photos[0].imageData).toBe('photo-0');
    expect(firstAreaOnly?.areas[1].locations[0].items[0].checkpoints[0].photos[0].imageData).toBe('');
    expect(await getDurablePendingSyncState()).toEqual({
      projectIds: [project.id],
      fullSyncNeeded: false,
    });
  });

  it('persists area media without scanning away attachments that were not hydrated', async () => {
    const project = createProject('Area media isolation project');
    for (const [index, areaName] of ['Apartment 2A', 'Apartment 2B'].entries()) {
      const area = createArea(project.id, areaName, index);
      const location = createLocation(area.id, 'Bedroom', 0);
      const item = createItem(location.id, 'Ceiling', 0);
      const checkpoint = createCheckpoint(item.id, 'Paint', 0);
      checkpoint.photos.push(createPhotoAttachment(checkpoint.id, `original-photo-${index}`));
      item.checkpoints.push(checkpoint);
      location.items.push(item);
      area.locations.push(location);
      project.areas.push(area);
    }
    await saveProject(project);

    const scopedProject = await getProjectForArea(project.id, project.areas[0].id);
    expect(scopedProject?.areas[1].locations[0].items[0].checkpoints[0].photos[0].imageData).toBe('');
    const firstCheckpoint = scopedProject!.areas[0].locations[0].items[0].checkpoints[0];
    firstCheckpoint.photos = [createPhotoAttachment(firstCheckpoint.id, 'updated-first-area-photo')];

    await saveProjectArea(scopedProject!, scopedProject!.areas[0].id);

    const restored = await getProject(project.id);
    expect(restored?.areas[0].locations[0].items[0].checkpoints[0].photos[0].imageData).toBe(
      'updated-first-area-photo'
    );
    expect(restored?.areas[1].locations[0].items[0].checkpoints[0].photos[0].imageData).toBe(
      'original-photo-1'
    );
  });

  it('keeps photo files separate when team copies share checkpoint IDs', async () => {
    const first = createProject('First team copy');
    const area = createArea(first.id, 'Apartment 3A', 0);
    const location = createLocation(area.id, 'Bedroom', 0);
    const item = createItem(location.id, 'Walls', 0);
    const checkpoint = createCheckpoint(item.id, 'Paint', 0);
    checkpoint.photos.push(createPhotoAttachment(checkpoint.id, 'first-photo'));
    item.checkpoints.push(checkpoint);
    location.items.push(item);
    area.locations.push(location);
    first.areas.push(area);
    await saveProjectPreserveTimestamps(first);

    const second = structuredClone(first);
    second.id = 'second-team-copy';
    second.areas[0].projectId = second.id;
    second.areas[0].locations[0].items[0].checkpoints[0].photos = [
      createPhotoAttachment(checkpoint.id, 'second-photo'),
    ];
    await saveProjectPreserveTimestamps(second);

    expect((await getProject(first.id))?.areas[0].locations[0].items[0].checkpoints[0].photos[0].imageData).toBe('first-photo');
    expect((await getProject(second.id))?.areas[0].locations[0].items[0].checkpoints[0].photos[0].imageData).toBe('second-photo');
    await deleteProject(second.id);
    expect((await getProject(first.id))?.areas[0].locations[0].items[0].checkpoints[0].photos[0].imageData).toBe('first-photo');
  });
});

import { describe, expect, it, vi } from 'vitest';
import {
  createProject, createArea, createLocation, createItem, createCheckpoint, createPhotoAttachment,
  getProject, getProjectForTeamReview, getPendingSharedAreaSyncsForProject, recordPendingSharedAreaSyncFailure,
  saveProject, saveReviewedSharedProject, listSharedProjectRecoveries, getSharedProjectRecoveryProject,
  resumeReviewedPendingSharedAreaSyncs, saveAreaNotes, saveProjectPreserveTimestamps,
} from '@/lib/db';
import { formatPendingSharedPullMessage, getPendingSharedPullState } from '@/features/collaboration/manualSharedPull';
import { combineTeamArea } from '@/features/collaboration/combineTeamArea';
import { getAreaStats, type Area } from '@/types';
import { hasLocalInspectionChanges } from '@/features/collaboration/localAreaChanges';
import { refreshSharedProject } from '@/features/sync/refreshSharedProject';

const from = vi.hoisted(() => vi.fn());
vi.mock('@/lib/collaboration/supabaseClient', () => ({
  getCollaborationSupabaseClient: () => ({ from }),
}));

function checkpoint(area: Area) {
  return area.locations[0].items[0].checkpoints[0];
}

async function fixture() {
  const local = createProject('Mixed revisions');
  local.sharedProjectId = crypto.randomUUID();
  local.sharedBaselinePublishedAt = new Date('2026-09-23T12:00:00Z');
  local.sharedSnapshotPublishedAt = new Date('2026-12-16T12:00:00Z');
  const unit = createArea(local.id, '12A', 0);
  const room = createLocation(unit.id, 'Kitchen', 0);
  const item = createItem(room.id, 'Wall', 0);
  const point = createCheckpoint(item.id, 'Paint', 0);
  item.checkpoints.push(point);
  room.items.push(item);
  unit.locations.push(room);
  unit.sharedVersion = 1;
  unit.notes = 'Phone note';
  point.comments = 'Phone comment';
  point.photos.push(createPhotoAttachment(point.id, 'data:image/jpeg;base64,QQ=='));
  const other = createArea(local.id, '4J', 1);
  other.updatedAt = local.sharedBaselinePublishedAt;
  other.sharedVersion = 5;
  local.areas.push(unit, other);
  await saveProject(local, [unit.id]);
  const [queued] = await getPendingSharedAreaSyncsForProject(local.id);
  await recordPendingSharedAreaSyncFailure(queued.key, queued.clientId, 'Newer team data', true, '40001');

  const team = structuredClone(unit);
  team.notes = 'Team note';
  checkpoint(team).comments = 'Team comment';
  checkpoint(team).photos = [createPhotoAttachment(point.id, 'data:image/jpeg;base64,Qg==')];
  const rows = [team, { ...other, notes: 'Another inspector' }].map((area, index) => ({
    area_id: area.id, project_id: local.sharedProjectId, version: index ? 6 : 2,
    published_at: '2026-12-14T12:00:00Z', payload_version: 1,
    area_payload: JSON.parse(JSON.stringify({ ...local, areas: [area] })),
  }));
  from.mockImplementation((table: string) => {
    const query = {
      select(columns: string) {
        if (columns.includes('project_payload')) throw new Error('Ambiguous legacy baseline');
        return query;
      },
      eq: () => query, gt: () => query, order: () => query,
      maybeSingle: async () => ({ data: table === 'shared_project_snapshots'
        ? { published_at: local.sharedBaselinePublishedAt!.toISOString() } : null, error: null }),
      range: async () => ({ data: rows, error: null }),
      in: async (_column: string, ids: string[]) => ({ data: rows.filter(row => ids.includes(row.area_id)), error: null }),
    };
    return query;
  });
  return { local: (await getProject(local.id))!, team };
}

describe('two-device conflict review', () => {
  it('recovers seven unqueued Janitor issues under a newer project timestamp and receives them on a second device', async () => {
    const phone = createProject('Two devices');
    phone.sharedProjectId = crypto.randomUUID();
    phone.sharedBaselinePublishedAt = new Date('2026-09-23T00:00:00Z');
    phone.sharedSnapshotPublishedAt = new Date('2026-12-17T00:00:00Z');
    const accepted = new Date('2026-12-16T10:00:00Z');
    const edited = new Date('2026-12-16T12:00:00Z');
    const next = new Date('2026-12-18T12:00:00Z');
    phone.updatedAt = edited;
    for (let floor = 1; floor <= 14; floor++) {
      const area = createArea(phone.id, 'Janitor - Floor ' + floor, floor, { areaTypeKey: 'janitor' });
      area.unitFloor = String(floor);
      area.sharedVersion = 1;
      area.sharedPublishedAt = accepted;
      area.updatedAt = accepted;
      const location = createLocation(area.id, 'Closet', 0);
      const item = createItem(location.id, 'Paint', 0);
      for (let index = 0; index < (floor <= 5 ? 2 : 1); index++) {
        const point = createCheckpoint(item.id, 'Issue ' + index, index);
        Object.assign(point, { issueState: 'open', status: 'needsReview', updatedAt: accepted });
        item.checkpoints.push(point);
      }
      location.items.push(item);
      area.locations.push(location);
      phone.areas.push(area);
    }
    const computer = structuredClone(phone);
    computer.id = crypto.randomUUID();
    computer.areas.forEach(area => { area.projectId = computer.id; });
    const team = structuredClone(phone);
    for (const area of phone.areas.slice(0, 7)) {
      const item = area.locations[0].items[0];
      const point = createCheckpoint(item.id, 'Phone issue', 3);
      Object.assign(point, { issueState: 'open', status: 'needsReview', updatedAt: edited });
      point.photos.push(createPhotoAttachment(point.id, 'data:image/jpeg;base64,QQ=='));
      item.checkpoints.push(point);
      area.updatedAt = edited;
    }
    const issues = (areas: Area[]) => areas.reduce((count, area) => count + getAreaStats(area).issues, 0);
    expect(issues(phone.areas)).toBe(26);
    expect(issues(computer.areas)).toBe(19);
    await saveProjectPreserveTimestamps(phone);
    await saveProjectPreserveTimestamps(computer);
    expect(await getPendingSharedAreaSyncsForProject(phone.id)).toHaveLength(0);
    expect(hasLocalInspectionChanges(phone)).toBe(true);
    from.mockImplementation((table: string) => {
      const rows = team.areas.map(area => ({
        area_id: area.id, version: area.sharedVersion, published_at: area.sharedPublishedAt!.toISOString(),
        project_id: team.sharedProjectId, payload_version: 1,
        area_payload: JSON.parse(JSON.stringify({ ...team, areas: [area] })),
      }));
      const query = {
        select: () => query, eq: () => query, gt: () => query, order: () => query,
        maybeSingle: async () => ({ data: table === 'shared_project_snapshots'
          ? { published_at: team.sharedBaselinePublishedAt!.toISOString() } : null, error: null }),
        range: async () => ({ data: rows, error: null }),
        in: async (_key: string, ids: string[]) => ({ data: rows.filter(row => ids.includes(row.area_id)), error: null }),
      };
      return query;
    });
    const source = (await getProjectForTeamReview(phone.id))!;
    const pull = await getPendingSharedPullState(source, 'manual-pull');
    expect(issues(pull.resolutionProject.areas)).toBe(26);
    expect(formatPendingSharedPullMessage(pull)).toContain('Janitor issues: 26 on this device → 26 after applying');
    expect(await saveReviewedSharedProject(pull.resolutionProject, source, pull.preservedLocalAreaIds, false)).toBe(true);
    const queued = await getPendingSharedAreaSyncsForProject(phone.id);
    expect(queued).toHaveLength(7);
    // Simulate the server accepting exactly the reviewed upload set.
    for (const row of queued) {
      const area = pull.resolutionProject.areas.find(area => area.id === row.areaId)!;
      team.areas[area.sortOrder - 1] = { ...area, sharedPublishedAt: next, sharedVersion: row.baseVersion + 1 };
    }
    expect(await refreshSharedProject(computer.id)).toBe('updated');
    const received = (await getProject(computer.id))!;
    expect(issues(received.areas)).toBe(26);
    expect(received.areas[0].locations[0].items[0].checkpoints.at(-1)?.photos[0].imageData).toBe('data:image/jpeg;base64,QQ==');
    expect(await getPendingSharedAreaSyncsForProject(computer.id)).toHaveLength(0);
  });

  it.each(['manual-pull', 'publish-conflict'] as const)('keeps both edits and loads a peer update through %s', async reason => {
    const { local } = await fixture();
    const pull = await getPendingSharedPullState(local, reason);
    expect(pull.combinedAreaNames).toEqual(['12A']);
    expect(pull.preservedLocalAreaIds).toEqual([local.areas[0].id]);
    expect(pull.resolutionProject.areas[1].notes).toBe('Another inspector');
    expect(checkpoint(local.areas[0]).photos).toHaveLength(1);
    expect(await saveReviewedSharedProject(pull.resolutionProject, local, pull.preservedLocalAreaIds, false)).toBe(true);
    const saved = (await getProject(local.id))!;
    expect(saved.areas[0].notes).toBe('Phone note\n\nTeam note');
    const point = checkpoint(saved.areas[0]);
    expect(point.comments).toBe('Phone comment\n\nTeam comment');
    expect(point.photos.map(photo => photo.imageData).sort()).toEqual(['data:image/jpeg;base64,QQ==', 'data:image/jpeg;base64,Qg==']);
    const [recovery] = await listSharedProjectRecoveries(local.sharedProjectId!);
    const original = (await getSharedProjectRecoveryProject(recovery.id))!;
    expect(checkpoint(original.areas[0]).photos[0].imageData).toBe('data:image/jpeg;base64,QQ==');
    expect(await getPendingSharedAreaSyncsForProject(local.id)).toMatchObject([
      { areaId: local.areas[0].id, baseVersion: 2, blockedByConflict: true, readyAfterConflictReview: true },
    ]);
    expect(await resumeReviewedPendingSharedAreaSyncs(local.id)).toBe(1);
  });

  it('applies a conflict without opening or rewriting unrelated Safari photos', async () => {
    const { local } = await fixture();
    const unchanged = createArea(local.id, 'Unchanged', 2, { areaTypeKey: 'janitor' });
    const room = createLocation(unchanged.id, 'Room', 0);
    const item = createItem(room.id, 'Wall', 0);
    for (let i = 0; i < 631; i++) {
      const point = createCheckpoint(item.id, 'Point ' + i, i);
      point.updatedAt = local.sharedBaselinePublishedAt!;
      for (let j = 0; j < 3; j++) {
        const data = 'data:image/jpeg;base64,' + btoa('saved ' + i + '-' + j);
        point.photos.push(createPhotoAttachment(point.id, data, data));
      }
      item.checkpoints.push(point);
    }
    room.items.push(item);
    unchanged.locations.push(room);
    unchanged.updatedAt = local.sharedBaselinePublishedAt!;
    local.areas.push(unchanged);
    vi.stubGlobal('navigator', { userAgent: 'iPhone AppleWebKit Safari', onLine: true });
    const writes: string[] = [];
    const partSizes: number[] = [];
    const put = IDBObjectStore.prototype.put;
    const add = IDBObjectStore.prototype.add;
    const read = IDBIndex.prototype.getAll;
    try {
      await saveProjectPreserveTimestamps(local);
      vi.spyOn(IDBIndex.prototype, 'getAll').mockImplementation(function (this: IDBIndex, key, count) {
        if (this.objectStore.name === 'checkpointMedia') {
          expect(this.name).toBe('by-project-area');
          expect(key).toEqual([local.id, local.areas[0].id]);
        }
        return read.call(this, key, count);
      });
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
        if (this.name === 'checkpointMedia') writes.push(value.checkpointId);
        return put.call(this, value, key);
      });
      vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
        if (this.name === 'sharedProjectRecovery') partSizes.push(value.mediaRecords.length);
        return add.call(this, value, key);
      });
      const source = (await getProjectForTeamReview(local.id))!;
      const pull = await getPendingSharedPullState(source, 'manual-pull');
      expect(checkpoint(pull.localProject.areas[0]).photos[0].imageData).toBe('data:image/jpeg;base64,QQ==');
      expect(checkpoint(pull.resolutionProject.areas[2]).photos[0].imageData).toBe('');
      expect(await saveReviewedSharedProject(pull.resolutionProject, pull.localProject, pull.preservedLocalAreaIds, false)).toBe(true);
      expect(writes).toEqual([checkpoint(local.areas[0]).id]);
      expect(Math.max(...partSizes)).toBeLessThanOrEqual(8);
      expect(partSizes.reduce((a, b) => a + b, 0)).toBe(632);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
    const [backup] = await listSharedProjectRecoveries(local.sharedProjectId!);
    const restored = (await getSharedProjectRecoveryProject(backup.id))!;
    const saved = (await getProject(local.id))!;
    expect(restored.areas[2]).toEqual(unchanged);
    expect(saved.areas[2]).toEqual(unchanged);
    expect(checkpoint(restored.areas[0]).photos).toHaveLength(1);
    expect(checkpoint(saved.areas[0]).photos).toHaveLength(2);
    expect(await getPendingSharedAreaSyncsForProject(local.id)).toHaveLength(1);
  });

  it('rejects late edits and leaves both versions available', async () => {
    const { local } = await fixture();
    const pull = await getPendingSharedPullState(local, 'publish-conflict');
    await saveAreaNotes(local.id, local.areas[0].id, 'Late phone edit');
    expect(await saveReviewedSharedProject(pull.resolutionProject, local, pull.preservedLocalAreaIds, false)).toBe(false);
    expect((await getProject(local.id))!.areas[0].notes).toBe('Late phone edit');
  });

  it('does not multiply notes, revive deleted photos, or silently replace different bytes', async () => {
    const { local, team } = await fixture();
    const area = local.areas[0];
    const merged = combineTeamArea(area, team);
    const retried = combineTeamArea(merged, team);
    expect(checkpoint(retried).photos).toHaveLength(2);
    expect(checkpoint(retried).comments).toBe(checkpoint(merged).comments);
    checkpoint(area).deletedPhotoIds = [checkpoint(team).photos[0].id];
    expect(checkpoint(combineTeamArea(area, team)).photos).toHaveLength(1);
    checkpoint(team).photos[0].id = checkpoint(area).photos[0].id;
    expect(() => combineTeamArea(area, team)).toThrow('different photos');
  });
});

import { mergeById } from '@/lib/mergeById';
import { isAreaInspectionComplete, type Area, type Checkpoint } from '@/types';

function combineNotes(local: string, team: string) {
  if (!local.trim()) return team;
  if (!team.trim() || local === team) return local;
  // Repeating a review after another version conflict must not multiply notes.
  const entries = new Set([...local.split('\n\n'), ...team.split('\n\n')]);
  return [...entries].join('\n\n');
}

function combineCheckpoint(local: Checkpoint, team: Checkpoint): Checkpoint {
  const newer = local.updatedAt >= team.updatedAt ? local : team;
  const deletedPhotoIds = new Set([...local.deletedPhotoIds ?? [], ...team.deletedPhotoIds ?? []]);
  const deletedFileIds = new Set([...local.deletedFileIds ?? [], ...team.deletedFileIds ?? []]);
  const photos = mergeById(local.photos, team.photos, (left, right) => {
    if (left.imageData && right.imageData && left.imageData !== right.imageData) {
      throw new Error('Two different photos have the same ID. Both copies were kept. Review this area before syncing.');
    }
    return left.imageData ? left : right;
  });
  const files = mergeById(local.files, team.files, (left, right) => {
    if (left.data && right.data && left.data !== right.data) {
      throw new Error('Two different files have the same ID. Both copies were kept. Review this area before syncing.');
    }
    return left.data ? left : right;
  });
  return {
    ...newer,
    comments: combineNotes(local.comments, team.comments),
    photos: photos.filter(photo => !deletedPhotoIds.has(photo.id)),
    files: files.filter(file => !deletedFileIds.has(file.id)),
    deletedPhotoIds: [...deletedPhotoIds],
    deletedFileIds: [...deletedFileIds],
  };
}

export function combineTeamArea(local: Area, team: Area): Area {
  if (local.id !== team.id || local.projectId !== team.projectId) {
    throw new Error('The team area does not match this local area.');
  }
  if (local.deletedAt || local.purgedAt || team.deletedAt || team.purgedAt) {
    throw new Error(`${local.name} has a conflicting deletion. Check Trash and the team copy before syncing this area.`);
  }
  const locations = mergeById(local.locations, team.locations, (left, right) => ({
    ...(left.updatedAt >= right.updatedAt ? left : right),
    items: mergeById(left.items, right.items, (localItem, teamItem) => ({
      ...(localItem.updatedAt >= teamItem.updatedAt ? localItem : teamItem),
      checkpoints: mergeById(localItem.checkpoints, teamItem.checkpoints, combineCheckpoint),
    })),
  }));
  return {
    ...local,
    locations,
    isComplete: isAreaInspectionComplete({ locations }),
    notes: combineNotes(local.notes, team.notes),
    updatedAt: new Date(Math.max(local.updatedAt.getTime(), team.updatedAt.getTime())),
    sharedVersion: team.sharedVersion,
    sharedPublishedAt: team.sharedPublishedAt,
  };
}

import type { Area, Project } from '@/types';

// Another unit's upload can move sharedSnapshotPublishedAt forward even when
// this unit's saved edit no longer has an upload queue entry.
export function hasLocalAreaChanges(area: Area, project: Project) {
  const accepted = area.sharedPublishedAt ?? project.sharedBaselinePublishedAt ?? project.sharedSnapshotPublishedAt;
  if (!accepted || area.deletedAt || area.purgedAt) return false;
  if (area.updatedAt > accepted) return true;
  return area.locations.some(room => room.items.some(item => item.checkpoints.some(point =>
    point.updatedAt > accepted && (point.status !== 'pending' || point.comments.trim()
      || point.photos.length || point.files?.length)
  )));
}

export function hasLocalInspectionChanges(project: Project) {
  return project.areas.some(area => hasLocalAreaChanges(area, project));
}

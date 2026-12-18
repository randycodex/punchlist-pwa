import { hasLocalInspectionChanges } from './localAreaChanges';
import { downloadMissingTeamAreas } from '@/lib/collaboration/incrementalSharedProjectSnapshot';
import { hasNewerSharedProjectRevisions } from '@/lib/collaboration/sharedProjectSnapshots';
import {
  appendDownloadedAreas, captureLocalProjectSaveToken, getPendingSharedAreaSyncsForProject,
  getProjectMetadata,
} from '@/lib/db';
import type { Project } from '@/types';

export async function checkManualTeamUpdates(project: Project) {
  const sourceToken = await captureLocalProjectSaveToken(project.id);
  const metadata = await getProjectMetadata(project.id);
  if (!metadata?.sharedProjectId || metadata.sharedProjectId !== project.sharedProjectId || metadata.deletedAt) {
    throw new Error('The team link changed. Reopen this project before getting updates.');
  }

  const { additions, failed } = await downloadMissingTeamAreas(metadata);
  const added = additions.length ? await appendDownloadedAreas(metadata, additions, sourceToken) : 0;
  const updated = await getProjectMetadata(project.id);
  if (!updated || updated.sharedProjectId !== metadata.sharedProjectId || updated.deletedAt) {
    throw new Error('Reopen the project to check the team link.');
  }
  const pending = await getPendingSharedAreaSyncsForProject(updated.id);
  const hasPendingAreaSyncs = pending.length > 0 || hasLocalInspectionChanges(updated);
  const needsReview = failed > 0 || hasPendingAreaSyncs || await hasNewerSharedProjectRevisions(updated);
  if (added || failed || !needsReview) {
    const message = added
      ? `Added ${added} missing team area${added === 1 ? '' : 's'}. Existing areas and local edits were kept.`
      : 'Your local copy was kept.';
    const details = [message];
    if (failed) details.push(`${failed} area${failed === 1 ? '' : 's'} failed to download. Try Get Team Updates again.`);
    if (hasPendingAreaSyncs) details.push('Local changes are still pending. Check Sync details before sending them.');
    else if (needsReview && !failed) details.push('Get Team Updates again to review other changes.');
    else if (!added && !failed) details.push('No newer team area versions found.');
    return { updated, needsReview, message: details.join(' ') };
  }
  return { sourceToken, hasPendingAreaSyncs };
}

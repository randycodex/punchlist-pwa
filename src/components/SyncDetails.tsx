'use client';

import { useEffect, useRef, useState } from 'react';
import { useSyncStatus } from '@/contexts/SyncStatusContext';
import {
  getPendingSharedAreaSyncs, getPendingSharedProjectMetadataSyncs, getProjectMetadata,
  SHARED_SYNC_QUEUE_CHANGED_EVENT,
} from '@/lib/db';
import { getSharedUploadPool } from '@/lib/collaboration/sharedTransferPool';
import { connectionInfo, setWifiOnly, waitingForWifi, wifiOnly } from '@/lib/syncNetwork';
import { resumePendingSharedAreaSyncs } from '@/lib/collaboration/sharedAreaSyncQueue';
import { isPendingSharedSyncVersionConflict } from '@/lib/collaboration/sharedSyncFailure';
import { hasPendingSyncState } from '@/lib/pendingSync';

async function readQueue(projectId?: string) {
  const [areas, metadata] = await Promise.all([getPendingSharedAreaSyncs(), getPendingSharedProjectMetadataSyncs()]);
  const rows = [...areas, ...metadata].filter(row => !projectId || row.localProjectId === projectId);
  const projects = new Map(await Promise.all([...new Set(rows.map(row => row.localProjectId))]
    .map(async id => {
      const project = await getProjectMetadata(id);
      return [id, { name: project?.projectName, areas: new Map(project?.areas.map(a => [a.id, a.name])) }] as const;
    })));
  return rows.map(row => {
    const project = projects.get(row.localProjectId);
    const name = 'areaId' in row && typeof row.areaId === 'string' ? project?.areas.get(row.areaId) ?? 'Area' : 'Project details';
    const ready = 'readyAfterConflictReview' in row && row.readyAfterConflictReview === true;
    const review = !ready && isPendingSharedSyncVersionConflict(row);
    return { ...row, ready, review, title: [project?.name, name].filter(Boolean).join(' · ') };
  }).sort((a, b) => Number(b.blockedByConflict) - Number(a.blockedByConflict));
}

export function SyncDetails({ projectId, online, signedIn, close, sync }: {
  projectId?: string; online: boolean; signedIn: boolean; close: () => void; sync: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { localSaveStatus, localSaveError, status, sharedTransferStatus } = useSyncStatus();
  const [rows, setRows] = useState<Awaited<ReturnType<typeof readQueue>>>();
  const [error, setError] = useState('');
  const [wifi, setWifi] = useState(wifiOnly);
  const [uploads, setUploads] = useState(() => getSharedUploadPool().snapshot());
  useEffect(() => {
    dialog.current?.showModal();
    let generation = 0;
    const refresh = () => {
      const current = ++generation;
      void readQueue(projectId).then(result => {
        if (generation === current) setRows(result);
      }).catch(() => {
        if (generation === current) setError('Could not read the saved queue.');
      });
    };
    refresh();
    window.addEventListener(SHARED_SYNC_QUEUE_CHANGED_EVENT, refresh);
    const timer = setInterval(() => setUploads(getSharedUploadPool().snapshot()), 1000);
    return () => {
      generation++;
      window.removeEventListener(SHARED_SYNC_QUEUE_CHANGED_EVENT, refresh);
      clearInterval(timer);
    };
  }, [projectId]);

  const needsReview = rows?.some(row => row.review);
  const backup = !signedIn || status === 'needs-auth' ? 'Sign in to back up'
    : status === 'error' ? 'Needs attention' : status === 'syncing' ? 'Sync in progress'
    : hasPendingSyncState() ? 'Changes waiting' : 'No changes queued';
  return (
    <dialog ref={dialog} onCancel={close} aria-label="Sync details"
      className="fixed inset-x-0 bottom-0 top-auto mx-auto mb-0 w-full max-w-lg rounded-t-3xl bg-white p-5 text-sm text-gray-900 backdrop:bg-black/40 dark:bg-gray-900 dark:text-white">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">Sync details</h2>
        <button className="h-11 px-3 font-semibold" onClick={close}>Close</button>
      </div>
      <p>{online ? 'Online' : 'Offline'} · {localSaveStatus === 'saved' ? 'Saved on this device'
        : localSaveStatus === 'error' ? localSaveError || 'Local save failed. Keep the app open.' : 'Saving…'}</p>
      <p className="mt-1">OneDrive · {backup}</p>
      <h3 className="mt-4 font-semibold">{projectId ? 'This project' : 'Team changes'}</h3>
      <div className="max-h-[35dvh] overflow-y-auto">
        {!rows && !error && <p>Checking queue…</p>}
        {rows?.length === 0 && <p>No team changes queued</p>}
        {rows?.map(row => <div key={row.key} className="border-b border-gray-400/30 py-2 break-words">
          <p>{row.title}</p>
          <p className={row.blockedByConflict && !row.ready ? 'text-red-500' : 'opacity-75'}>
            {row.ready ? 'Updates applied · Sync now to send reviewed changes'
              : row.review ? 'Needs review · The team also edited this area or project.'
              : (row.blockedByConflict ? 'Needs attention' : 'Queued') + (row.lastError ? ' · ' + row.lastError : '')}
          </p>
        </div>)}
      </div>
      <p className="mt-3">Team attachments on this device · {uploads.activeFiles} uploading · {uploads.queued} waiting</p>
      {(connectionInfo()?.type || wifi) && <label className="flex min-h-12 items-center gap-3">
        <input type="checkbox" className="size-5" checked={wifi} onChange={event => {
          try {
            setWifiOnly(event.target.checked);
            setWifi(event.target.checked);
            if (!event.target.checked) resumePendingSharedAreaSyncs();
          } catch { setError('Could not save your network preference.'); }
        }} />
        Only auto-upload team attachments on Wi-Fi
      </label>}
      {waitingForWifi() && <p>Automatic team uploads with new attachments are waiting for Wi-Fi.</p>}
      {error && <p role="alert">{error}</p>}
      <button className="mt-4 mb-[env(safe-area-inset-bottom)] h-12 w-full rounded-xl bg-blue-600 font-semibold text-white disabled:opacity-50"
        disabled={!online || localSaveStatus !== 'saved' || status === 'syncing' || !!sharedTransferStatus}
        onClick={() => { close(); sync(); }}>{needsReview ? 'Sync and review changes' : 'Sync now'}</button>
    </dialog>
  );
}

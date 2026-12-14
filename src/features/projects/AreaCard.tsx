'use client';

import { AREA_LOCKING_ENABLED } from '@/lib/collaboration/areaLocking';

import AreaUpdatedDate from './AreaUpdatedDate';
import UnitPhotoDropTarget from './UnitPhotoDropTarget';
import { useAppSettings } from '@/contexts/AppSettingsContext';
import { memo } from 'react';
import Link from 'next/link';
import { Check, ChevronRight, Square } from 'lucide-react';
import CollaborationAvatar from '@/components/CollaborationAvatar';
import MetadataLine from '@/components/MetadataLine';
import type { Project } from '@/types';

export type AreaCardMetrics = {
  stats: { total: number; ok: number; issues: number };
  pending: number;
  progress: number;
  okPercent: number;
  issuePercent: number;
  photoCount: number;
  commentCount: number;
};

export type AreaCardClaimDisplay = {
  ownership: 'mine' | 'other';
  label: string;
  avatarUrl?: string;
  expiresAt?: Date;
};

type AreaCardProps = {
  projectId: string;
  area: Project['areas'][number];
  displayName: string;
  showUpdatedDate: boolean;
  metric?: AreaCardMetrics;
  claimStatus?: AreaCardClaimDisplay;
  showOnlyIssues: boolean;
  onPhotosSaved: () => void;
  deleteMode: boolean;
  isSelected: boolean;
  onToggleSelection: (areaId: string) => void;
  onBlockedByClaim: () => void;
  onPrimeOpen: (areaId: string) => void;
  onOpenArea: (areaId: string) => void;
  nested?: boolean;
};

export const AreaCard = memo(function AreaCard({
  projectId,
  area,
  displayName,
  showUpdatedDate,
  metric,
  claimStatus,
  showOnlyIssues,
  onPhotosSaved,
  deleteMode,
  isSelected,
  onToggleSelection,
  onBlockedByClaim,
  onPrimeOpen,
  onOpenArea,
  nested = false,
}: AreaCardProps) {
  const { setInspectionShowOnlyIssues } = useAppSettings();
  const areaStats = metric?.stats ?? { total: 0, ok: 0, issues: 0 };
  const photoCount = metric?.photoCount ?? 0;
  const blockedByClaim = AREA_LOCKING_ENABLED && claimStatus?.ownership === 'other';
  const showOtherClaim = AREA_LOCKING_ENABLED && claimStatus?.ownership === 'other';

  return (
    <UnitPhotoDropTarget projectId={projectId} area={area} label={displayName} disabled={deleteMode || blockedByClaim} onSaved={onPhotosSaved}>
    <div
      data-area-id={area.id}
      onPointerDown={(event) => {
        if (deleteMode || blockedByClaim) return;
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        onPrimeOpen(area.id);
      }}
      onMouseEnter={() => {
        if (!deleteMode && !blockedByClaim) onPrimeOpen(area.id);
      }}
      onContextMenu={(event) => {
        if (!deleteMode) {
          event.preventDefault();
        }
      }}
      onClick={() => {
        if (deleteMode) onToggleSelection(area.id);
      }}
      className={`main-card-surface area-card-surface card-surface block transition-all ${nested ? 'floor-area-card rounded-[1.25rem] p-3 sm:p-4' : 'rounded-[1.65rem] p-4 sm:p-5'} ${
        isSelected
          ? 'ring-2 ring-orange-500 bg-orange-50 dark:bg-orange-500/[0.14]'
          : blockedByClaim
            ? 'opacity-80'
            : 'hover:-translate-y-px dark:hover:bg-white/[0.07]'
      } ${deleteMode ? 'cursor-pointer' : ''}`}
    >
      <div className="flex items-start gap-3">
        <Link
          href={deleteMode || blockedByClaim ? '#' : `/project/${projectId}/area/${area.id}`}
          tabIndex={deleteMode ? -1 : undefined}
          onClick={(event) => {
            if (deleteMode || blockedByClaim) {
              event.preventDefault();
              if (blockedByClaim) onBlockedByClaim();
              return;
            }
            setInspectionShowOnlyIssues(showOnlyIssues);
            onOpenArea(area.id);
          }}
          onContextMenu={(event) => {
            if (!deleteMode) event.preventDefault();
          }}
          className="flex-1 min-w-0"
        >
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3
                className={`truncate text-[1.05rem] font-semibold tracking-[-0.02em] ${
                  AREA_LOCKING_ENABLED && claimStatus?.ownership === 'mine' ? 'accent-text' : 'text-gray-900 dark:text-white'
                }`}
              >
                {displayName}
              </h3>
              {area.isComplete && <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">Complete</span>}
              {!area.isComplete && !areaStats.issues && <span className="text-xs text-gray-500 dark:text-gray-400">
                {areaStats.ok ? 'In progress' : 'Pending'}
              </span>}
              {showUpdatedDate && <AreaUpdatedDate area={area} />}
              {showOtherClaim && (
                <span className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-200">
                  <CollaborationAvatar
                    name={claimStatus.label}
                    src={claimStatus.avatarUrl}
                    size="xs"
                  />
                  <span className="truncate">{claimStatus.label}</span>
                </span>
              )}
            </div>
            <MetadataLine className="mt-2" issues={areaStats.issues} photos={photoCount} notes={metric?.commentCount ?? 0} />
          </div>
        </Link>
        <div className="flex shrink-0 self-stretch flex-col items-center">
          <Link
            href={deleteMode || blockedByClaim ? '#' : `/project/${projectId}/area/${area.id}`}
            role={deleteMode ? 'button' : undefined}
            aria-pressed={deleteMode ? isSelected : undefined}
            onKeyDown={(event) => {
              if (deleteMode && event.key === ' ') {
                event.preventDefault();
                onToggleSelection(area.id);
              }
            }}
            onClick={(event) => {
              if (deleteMode || blockedByClaim) {
                event.preventDefault();
                if (blockedByClaim) onBlockedByClaim();
                return;
              }
              setInspectionShowOnlyIssues(showOnlyIssues);
              onOpenArea(area.id);
            }}
            onContextMenu={(event) => {
              if (!deleteMode) event.preventDefault();
            }}
            onPointerDown={(event) => {
              event.stopPropagation();
              if (!deleteMode && !blockedByClaim) onPrimeOpen(area.id);
            }}
            onMouseEnter={() => {
              if (!deleteMode && !blockedByClaim) onPrimeOpen(area.id);
            }}
            className="soft-control mt-1 flex h-10 w-10 items-center justify-center rounded-[1rem] text-gray-500 transition hover:text-gray-700 dark:text-gray-300 dark:hover:text-white"
            aria-label={deleteMode ? `${isSelected ? 'Deselect' : 'Select'} ${displayName}` : `Open ${displayName}`}
          >
            {deleteMode
              ? isSelected
                ? <Check className="h-5 w-5 text-orange-500" aria-hidden="true" />
                : <Square className="h-5 w-5 text-gray-400" aria-hidden="true" />
              : <ChevronRight className="w-5 h-5 text-gray-400" />}
          </Link>
        </div>
      </div>
    </div>
    </UnitPhotoDropTarget>
  );
});

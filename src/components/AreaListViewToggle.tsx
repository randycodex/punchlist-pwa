'use client';

import type { AreaListViewMode } from '@/features/projects/areaListView';

const modes = [['grouped', 'By floor'], ['type', 'By type'], ['all', 'All']] as const;

export default function AreaListViewToggle({ value, onChange }: {
  value: AreaListViewMode;
  onChange: (mode: AreaListViewMode) => void;
}) {
  return (
    <div role="group" aria-label="Organize areas" className="soft-control mx-auto mb-3 grid w-full max-w-6xl grid-cols-3 gap-1 rounded-2xl p-1">
      {modes.map(([mode, label]) => (
        <button key={mode} type="button" aria-pressed={value === mode} onClick={() => onChange(mode)}
          className={`min-h-11 rounded-xl text-sm font-semibold ${value === mode ? 'bg-white text-gray-900 shadow-sm dark:bg-zinc-700 dark:text-white' : 'text-gray-600 dark:text-gray-300'}`}>
          {label}
        </button>
      ))}
    </div>
  );
}

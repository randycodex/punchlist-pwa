'use client';

import type { AreaListViewMode } from '@/features/projects/areaListView';

type AreaListViewToggleProps = {
  value: AreaListViewMode;
  disabled: boolean;
  onChange: (value: AreaListViewMode) => void;
};

export default function AreaListViewToggle({ value, disabled, onChange }: AreaListViewToggleProps) {
  const isGrouped = value === 'grouped';

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onChange(isGrouped ? 'all' : 'grouped')}
      className={`min-h-10 w-full min-w-0 rounded-full px-1.5 py-2 text-center text-[12px] font-medium transition-colors disabled:opacity-50 ${
        isGrouped
          ? 'bg-[#EEDC82] text-gray-900 hover:bg-[#EEDC82] dark:bg-[#191970] dark:text-white dark:hover:bg-[#191970]'
          : 'bg-black/[0.08] text-gray-700 hover:bg-black/[0.12] dark:bg-white/[0.08] dark:text-gray-300 dark:hover:bg-white/[0.12]'
      }`}
      aria-label="Group areas by type"
      aria-pressed={isGrouped}
      title={disabled ? 'Date sort shows all areas in one list' : undefined}
    >
      Grouped
    </button>
  );
}

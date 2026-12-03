import type { Area } from '@/types';
import { getAreaUpdatedAt } from './areaListView';

const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

export default function AreaUpdatedDate({ area }: { area: Area }) {
  const updatedAt = getAreaUpdatedAt(area);
  if (!Number.isFinite(updatedAt?.getTime())) return null;

  return (
    <time dateTime={updatedAt.toISOString()} className="shrink-0 whitespace-nowrap text-xs text-gray-600 dark:text-gray-400">
      Updated {dateFormatter.format(updatedAt)}
    </time>
  );
}

const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

export default function AreaUpdatedDate({ updatedAt }: { updatedAt: Date }) {
  if (!Number.isFinite(updatedAt?.getTime())) return null;

  return (
    <time dateTime={updatedAt.toISOString()} className="shrink-0 whitespace-nowrap text-xs text-gray-600 dark:text-gray-400">
      Updated {dateFormatter.format(updatedAt)}
    </time>
  );
}

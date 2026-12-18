export function mergeById<T extends { id: string }>(
  localItems: T[] = [],
  remoteItems: T[] = [],
  mergeItem: (localItem: T, remoteItem: T) => T
) {
  const merged = new Map<string, T>();
  for (const item of remoteItems) {
    merged.set(item.id, item);
  }
  for (const localItem of localItems) {
    const remoteItem = merged.get(localItem.id);
    merged.set(localItem.id, remoteItem ? mergeItem(localItem, remoteItem) : localItem);
  }
  return [...merged.values()];
}

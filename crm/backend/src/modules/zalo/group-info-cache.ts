// Bound the lifetime and size to one connected nick. Only small group headers are cached.
export function groupInfoCache<T>(load: (id: string) => Promise<T>) {
  const entries = new Map<string, { expires: number; value: Promise<T> }>();
  return {
    read(id: string) {
      const cached = entries.get(id);
      if (cached && cached.expires > Date.now()) return cached.value;
      entries.delete(id);
      if (entries.size >= 512) entries.delete(entries.keys().next().value!);
      const value = load(id).catch(err => {
        if (entries.get(id)?.value === value) entries.delete(id);
        throw err;
      });
      entries.set(id, { expires: Date.now() + 60_000, value });
      return value;
    },
    invalidate(id: string) { entries.delete(id); },
  };
}

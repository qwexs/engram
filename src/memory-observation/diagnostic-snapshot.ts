import { isDeepStrictEqual } from "node:util";

// Per-report only. Revalidate reused inputs with the original reader (including
// its path, size and parsing checks). File timestamps can miss in-place edits.
// On drift or corruption discard the report and take the original uncached path.
export function diagnosticSnapshot<T, R>(
  load: (dir: string, watch?: (path: string, bytes: number) => void) => T,
  inspect: (get: (dir: string) => T) => R,
): R {
  const cache = new Map<string,T>();
  let remaining = 32 * 1024 * 1024;
  const get = (dir: string) => {
    if (cache.has(dir)) return cache.get(dir)!;
    if (remaining <= 0) return load(dir);
    const data = load(dir, (_, bytes) => { remaining -= bytes; });
    if (remaining >= 0) cache.set(dir, data);
    return data;
  };
  const result = inspect(get);
  try {
    if ([...cache].every(([dir, before]) => isDeepStrictEqual(load(dir), before))) return result;
  } catch {
    // Unreadable state must take the same error path as a fresh inspection.
  }
  cache.clear();
  return inspect(load);
}

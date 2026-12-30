import { isDeepStrictEqual } from "node:util";

// Per-report only. Revalidate reused inputs with the original reader (including
// its path, size and parsing checks). File timestamps can miss in-place edits.
// A busy report may retry one content mismatch with a fresh bounded cache.
// Unreadable state or repeated drift uses the original uncached path.
export function diagnosticSnapshot<T, R>(
  load: (dir: string, watch?: (path: string, bytes: number) => void) => T,
  inspect: (get: (dir: string) => T) => R,
): R {
  for (let attempt = 0; attempt < 2; attempt++) {
    const cache = new Map<string,T>();
    let remaining = 32 * 1024 * 1024;
    let hits = 0;
    const get = (dir: string) => {
      if (cache.has(dir)) { hits++; return cache.get(dir)!; }
      if (remaining <= 0) return load(dir);
      const data = load(dir, (_, bytes) => { remaining -= bytes; });
      if (remaining >= 0) cache.set(dir, data);
      return data;
    };
    const result = inspect(get);
    try {
      if ([...cache].every(([dir, before]) => isDeepStrictEqual(load(dir), before))) return result;
      // Only retry if reuse outweighs a second full content verification.
      if (hits <= cache.size) break;
    } catch {
      break;
    } finally { cache.clear(); }
  }
  return inspect(load);
}

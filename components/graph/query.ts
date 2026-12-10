// Filtering, facets and file search for the map. Pure functions, unit-tested in tests/ui.

export interface FileFacts {
  id: string;
  name: string;
  layer: string;
  language: string;
}

export interface GraphFilters {
  /** Layers to keep; empty = all. */
  layers: readonly string[];
  /** Languages to keep; empty = all. */
  languages: readonly string[];
  /** Keep only files that are part of an import cycle. */
  onlyCycles: boolean;
}

export const NO_FILTERS: GraphFilters = { layers: [], languages: [], onlyCycles: false };

export const filtersActive = (f: GraphFilters) => f.layers.length > 0 || f.languages.length > 0 || f.onlyCycles;

export function applyFilters<T extends FileFacts>(files: readonly T[], f: GraphFilters, inCycle: ReadonlySet<string>): T[] {
  if (!filtersActive(f)) return [...files];
  const layers = new Set(f.layers),
    langs = new Set(f.languages);
  return files.filter(
    n => (!layers.size || layers.has(n.layer)) && (!langs.size || langs.has(n.language)) && (!f.onlyCycles || inCycle.has(n.id)),
  );
}

/** Values present in the data with counts, most common first (ties by name). */
export function facetCounts(files: readonly FileFacts[], key: 'layer' | 'language'): { value: string; count: number }[] {
  const m = new Map<string, number>();
  for (const f of files) m.set(f[key], (m.get(f[key]) ?? 0) + 1);
  return [...m.entries()].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

export const toggleValue = (list: readonly string[], v: string) => (list.includes(v) ? list.filter(x => x !== v) : [...list, v]);

export interface SearchHit {
  id: string;
  score: number;
}

/**
 * Rank files by how well their name or path matches `query` (case-insensitive).
 * 0 exact name, 1 name prefix, 2 name substring, 3 path segment prefix, 4 path substring, 5 every word somewhere in the path.
 * Lower is better; ties go to the shorter path, then alphabetical.
 */
export function searchFiles(files: readonly Pick<FileFacts, 'id' | 'name'>[], query: string, limit = 20): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const words = q.split(/\s+/).filter(Boolean);
  const hits: SearchHit[] = [];
  for (const f of files) {
    const name = f.name.toLowerCase(),
      path = f.id.toLowerCase();
    let score = -1;
    if (name === q) score = 0;
    else if (name.startsWith(q)) score = 1;
    else if (name.includes(q)) score = 2;
    else if (path.split('/').some(seg => seg.startsWith(q))) score = 3;
    else if (path.includes(q)) score = 4;
    else if (words.length > 1 && words.every(w => path.includes(w))) score = 5;
    if (score >= 0) hits.push({ id: f.id, score });
  }
  hits.sort((a, b) => a.score - b.score || a.id.length - b.id.length || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return limit > 0 ? hits.slice(0, limit) : hits;
}

/** Map file ids to the view items that contain them (a file, or the cluster it sits in). */
export function itemsContaining(ids: Iterable<string>, ownerOf: ReadonlyMap<string, string>): Set<string> {
  const out = new Set<string>();
  for (const id of ids) {
    const o = ownerOf.get(id);
    if (o) out.add(o);
  }
  return out;
}

/** Next index for arrow-key navigation in a results list (wraps around). -1 means nothing selected. */
export function moveActive(current: number, length: number, key: string): number {
  if (!length) return -1;
  if (key === 'ArrowDown') return current < 0 ? 0 : (current + 1) % length;
  if (key === 'ArrowUp') return current <= 0 ? length - 1 : current - 1;
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  return current;
}

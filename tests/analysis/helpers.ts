import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { AnalysisInput } from '../../server/engine/analysis/types';

/** Loads every file of fixtures/analysis/<name> as repo-relative analysis inputs (configs included). */
export function loadFixture(name: string): AnalysisInput[] {
  const root = path.resolve('fixtures', 'analysis', name);
  const out: AnalysisInput[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else out.push({ path: path.relative(root, full).split(path.sep).join('/'), text: readFileSync(full, 'utf8') });
    }
  };
  walk(root);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** Builds inputs from a path -> text record. */
export function repo(files: Record<string, string>): AnalysisInput[] {
  return Object.entries(files).map(([p, text]) => ({ path: p, text }));
}

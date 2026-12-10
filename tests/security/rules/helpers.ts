import path from 'node:path';
import type { Finding } from '../../../lib/types';
import { buildStructure } from '../../../server/engine/parse';
import type { SourceFile } from '../../../server/engine/source';
import { runSecurityRules } from '../../../server/security/engine';

const LANG: Record<string, string> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.py': 'Python',
};

export function sourceFile(filePath: string, text: string, isTest = false): SourceFile {
  return { path: filePath, text, language: LANG[path.extname(filePath)] ?? 'Other', isTest };
}

/** Runs the whole engine over in-memory files (no call sites). */
export function scan(files: { path: string; text: string; isTest?: boolean }[]): Finding[] {
  const src = files.map(f => sourceFile(f.path, f.text, f.isTest ?? false));
  const structure = buildStructure(src);
  return runSecurityRules({ files: src, structure, nodes: structure.nodes, edges: structure.edges, sites: [] });
}

export function scanOne(filePath: string, text: string, isTest = false): Finding[] {
  return scan([{ path: filePath, text, isTest }]);
}

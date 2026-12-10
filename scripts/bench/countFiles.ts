/**
 * Counts the code files Arcwise would analyse in local checkouts, with the same walker the pipeline uses (walkRepo:
 * same ignored directories, extensions, binary and size rules). Used to pick benchmark repositories by measured size.
 *
 *   npx tsx scripts/bench/countFiles.ts <checkout> [<checkout> ...]
 */
import path from 'node:path';
import { walkRepo } from '../../server/engine/source';

async function main() {
  for (const dir of process.argv.slice(2)) {
    try {
      const src = await walkRepo(path.resolve(dir), 'n/a', 'n/a', { maxFiles: 200_000, maxMb: 5_000 }, async () => {});
      const tests = src.files.filter(f => f.isTest).length;
      const langs = new Map<string, number>();
      for (const f of src.files) langs.set(f.language, (langs.get(f.language) ?? 0) + 1);
      console.log(
        `${path.basename(dir)}\t${src.files.length} code files (${tests} test)\t${[...langs].map(([l, n]) => `${l} ${n}`).join(', ')}`,
      );
    } catch (e) {
      console.log(`${path.basename(dir)}\tERROR ${(e as Error).message}`);
    }
  }
}

void main();

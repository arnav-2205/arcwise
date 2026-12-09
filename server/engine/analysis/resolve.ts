// Import resolution for TypeScript/JavaScript and Python.
//
// Certainty rules (never report a heuristic as resolved):
//  - resolved   : deterministic match (relative path exists, tsconfig/workspace alias matched exactly one file, bare package name).
//  - heuristic  : several candidate files exist, or a layout guess was needed (python search roots, dist->src mapping, '@/' -> src/).
//  - unresolved : the specifier looks internal but no target file exists.
import { builtinModules } from 'node:module';
import ts from 'typescript';
import type { Certainty, ImportKind } from '../../contracts/analysis';
import { extOf } from './languages';
import { isPythonStdlib } from './pyStdlib';

export interface ImportRef {
  specifier: string;
  names: string[];
  kind: ImportKind;
  language: 'typescript' | 'javascript' | 'python';
}

export interface ResolvedTarget {
  to: string | null;
  certainty: Certainty;
  /** Package name when the import is external, otherwise null. */
  external: string | null;
}

export interface WorkspacePackage {
  name: string;
  dir: string;
}

export interface Resolver {
  /** Zero targets means "not an edge" (asset imports such as './x.css'). */
  resolve(from: string, ref: ImportRef): ResolvedTarget[];
  workspaces: WorkspacePackage[];
}

export interface ResolverInput {
  /** All analysable code file paths (repo-relative, forward slashes). */
  files: Iterable<string>;
  /** Config file contents by path: tsconfig*.json, jsconfig*.json, package.json, pnpm-workspace.yaml. */
  configs: ReadonlyMap<string, string>;
}

const JS_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
const JS_TO_TS: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
const ASSET_EXTS = new Set([
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.json',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.md',
  '.mdx',
  '.txt',
  '.html',
  '.woff',
  '.woff2',
  '.ttf',
  '.wasm',
  '.graphql',
  '.gql',
  '.yaml',
  '.yml',
]);
const BUILTINS = new Set(builtinModules.map(m => m.replace(/^node:/, '')));
const COMMON_CONDITIONS = ['source', 'types', 'import', 'module', 'require', 'node', 'default'];

// ---------------------------------------------------------------- path helpers

export function dirOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

function joinPath(dir: string, rel: string): string {
  return dir ? `${dir}/${rel}` : rel;
}

/** Normalises '.' and '..' segments; returns null when the path escapes the repository root. */
export function normalizePath(p: string): string | null {
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.join('/');
}

export function packageNameOf(spec: string): string {
  const s = spec.replace(/^node:/, '');
  const parts = s.split('/');
  return s.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

type Has = (p: string) => boolean;

/** Probes a JS/TS module path: exact file, the ESM `.js` -> `.ts` convention, appended extensions, then `/index.*`. */
export function probeJsFile(base: string, has: Has): string | null {
  if (has(base)) return base;
  const ext = extOf(base);
  const alt = JS_TO_TS[ext];
  if (alt) {
    const stem = base.slice(0, -ext.length);
    for (const e of alt) if (has(stem + e)) return stem + e;
  }
  for (const e of JS_EXTS) if (has(base + e)) return base + e;
  for (const e of JS_EXTS) if (has(`${base}/index${e}`)) return `${base}/index${e}`;
  return null;
}

// ---------------------------------------------------------------- tsconfig

interface EffectiveTsConfig {
  /** Directory the baseUrl points to (repo-relative), or null when no baseUrl is configured. */
  baseDir: string | null;
  /** Directory `paths` targets are relative to. */
  pathsBase: string;
  paths: [string, string[]][] | null;
}

interface RawTsConfig {
  baseDir?: string;
  pathsBase?: string;
  paths?: [string, string[]][];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseJsonc(path: string, text: string): Record<string, unknown> | null {
  const r = ts.parseConfigFileTextToJson(path, text);
  return isRecord(r.config) ? r.config : null;
}

function globToRegExp(glob: string): RegExp {
  let g = glob.replace(/^\.\//, '').replace(/\/+$/, '');
  g = g.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  g = g
    .replace(/\*\*\/?/g, '')
    .replace(/\*/g, '[^/]*')
    .replace(//g, '(?:.*/)?')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${g}$`);
}

function parsePnpmPackages(text: string): string[] {
  const out: string[] = [];
  let inPackages = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '');
    if (/^packages\s*:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      const m = /^\s*-\s*['"]?([^'"]+?)['"]?\s*$/.exec(line);
      if (m) out.push(m[1]);
      else if (/^\S/.test(line) && line.trim() !== '') inPackages = false;
    }
  }
  return out;
}

function pickAll(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) pickAll(x, out);
  else if (isRecord(v)) {
    const keys = Object.keys(v);
    const ordered = [...COMMON_CONDITIONS.filter(k => keys.includes(k)), ...keys.filter(k => !COMMON_CONDITIONS.includes(k))];
    for (const k of ordered) pickAll(v[k], out);
  }
  return out;
}

/** Targets of a package.json `exports` field for a subpath key ('.' or './sub'). */
function exportsTargets(exp: unknown, subKey: string): string[] {
  if (exp === undefined || exp === null) return [];
  if (typeof exp === 'string' || Array.isArray(exp)) return subKey === '.' ? pickAll(exp) : [];
  if (!isRecord(exp)) return [];
  const keys = Object.keys(exp);
  if (!keys.some(k => k.startsWith('.'))) return subKey === '.' ? pickAll(exp) : [];
  if (subKey in exp) return pickAll(exp[subKey]);
  let best: { key: string; captured: string } | null = null;
  for (const k of keys) {
    const star = k.indexOf('*');
    if (star < 0) continue;
    const prefix = k.slice(0, star);
    const suffix = k.slice(star + 1);
    if (
      subKey.startsWith(prefix) &&
      subKey.endsWith(suffix) &&
      subKey.length >= k.length - 1 &&
      (!best || prefix.length > best.key.indexOf('*'))
    )
      best = { key: k, captured: subKey.slice(prefix.length, subKey.length - suffix.length) };
  }
  return best ? pickAll(exp[best.key]).map(t => t.replace(/\*/g, best.captured)) : [];
}

interface PackageInfo {
  name: string;
  dir: string;
  json: Record<string, unknown>;
}

// ---------------------------------------------------------------- resolver

export function createResolver(input: ResolverInput): Resolver {
  const fileSet = new Set(input.files);
  const has: Has = p => fileSet.has(p);
  const configs = input.configs;

  // ---- tsconfig / jsconfig
  const rawCache = new Map<string, RawTsConfig | null>();
  const loadRaw = (path: string, depth: number): RawTsConfig | null => {
    if (rawCache.has(path)) return rawCache.get(path) ?? null;
    rawCache.set(path, null); // cycle guard
    const text = configs.get(path);
    if (text === undefined || depth > 10) return null;
    const json = parseJsonc(path, text);
    if (!json) return null;
    const dir = dirOf(path);
    let merged: RawTsConfig = {};
    const ext = json.extends;
    const parents = typeof ext === 'string' ? [ext] : Array.isArray(ext) ? ext.filter((x): x is string => typeof x === 'string') : [];
    for (const p of parents) {
      if (!p.startsWith('.')) continue; // package extends (e.g. @tsconfig/node20) live outside the repository
      const target = normalizePath(joinPath(dir, p));
      if (target === null) continue;
      const found = [target, `${target}.json`].find(c => configs.has(c));
      const parent = found ? loadRaw(found, depth + 1) : null;
      if (parent) merged = { ...merged, ...parent };
    }
    const co = isRecord(json.compilerOptions) ? json.compilerOptions : {};
    if (typeof co.baseUrl === 'string') {
      const b = normalizePath(joinPath(dir, co.baseUrl));
      if (b !== null) merged.baseDir = b;
    }
    if (isRecord(co.paths)) {
      const entries: [string, string[]][] = [];
      for (const [k, v] of Object.entries(co.paths))
        if (Array.isArray(v)) entries.push([k, v.filter((x): x is string => typeof x === 'string')]);
      merged.paths = entries;
      merged.pathsBase = dir;
    }
    rawCache.set(path, merged);
    return merged;
  };

  const effectiveByDir = new Map<string, EffectiveTsConfig | null>();
  const configAtDir = (dir: string): EffectiveTsConfig | null | undefined => {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const p = joinPath(dir, name);
      if (!configs.has(p)) continue;
      const raw = loadRaw(p, 0);
      if (!raw) return null;
      const baseDir = raw.baseDir ?? null;
      return { baseDir, pathsBase: baseDir ?? raw.pathsBase ?? dir, paths: raw.paths ?? null };
    }
    return undefined;
  };
  const nearestConfig = (fromDir: string): EffectiveTsConfig | null => {
    const cached = effectiveByDir.get(fromDir);
    if (cached !== undefined) return cached;
    let result: EffectiveTsConfig | null = null;
    const own = configAtDir(fromDir);
    if (own !== undefined) result = own;
    else if (fromDir !== '') result = nearestConfig(dirOf(fromDir));
    effectiveByDir.set(fromDir, result);
    return result;
  };

  // ---- workspaces
  const packages: PackageInfo[] = [];
  for (const [p, text] of configs) {
    if (p.slice(p.lastIndexOf('/') + 1) !== 'package.json') continue;
    try {
      const json: unknown = JSON.parse(text);
      if (isRecord(json)) packages.push({ name: typeof json.name === 'string' ? json.name : '', dir: dirOf(p), json });
    } catch {
      // A malformed package.json is simply not a workspace member; nothing else depends on it.
    }
  }
  const workspaceByName = new Map<string, PackageInfo>();
  const declared: { base: string; patterns: string[] }[] = [];
  for (const pkg of packages) {
    const ws = pkg.json.workspaces;
    const list = Array.isArray(ws) ? ws : isRecord(ws) && Array.isArray(ws.packages) ? ws.packages : [];
    const patterns = list.filter((x): x is string => typeof x === 'string');
    if (patterns.length) declared.push({ base: pkg.dir, patterns });
  }
  for (const [p, text] of configs) {
    if (p.slice(p.lastIndexOf('/') + 1) === 'pnpm-workspace.yaml') declared.push({ base: dirOf(p), patterns: parsePnpmPackages(text) });
  }
  for (const d of declared) {
    const inc = d.patterns.filter(x => !x.startsWith('!')).map(globToRegExp);
    const exc = d.patterns.filter(x => x.startsWith('!')).map(x => globToRegExp(x.slice(1)));
    for (const pkg of packages) {
      if (!pkg.name || pkg.dir === d.base) continue;
      if (d.base !== '' && !pkg.dir.startsWith(`${d.base}/`)) continue;
      const rel = d.base ? pkg.dir.slice(d.base.length + 1) : pkg.dir;
      if (inc.some(r => r.test(rel)) && !exc.some(r => r.test(rel))) workspaceByName.set(pkg.name, pkg);
    }
  }
  const workspaces: WorkspacePackage[] = [...workspaceByName.values()]
    .map(p => ({ name: p.name, dir: p.dir }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const probeInPackage = (pkg: PackageInfo, rel: string): { to: string; exact: boolean } | null => {
    const clean = rel.replace(/^\.\//, '');
    const base = normalizePath(joinPath(pkg.dir, clean));
    if (base === null) return null;
    const direct = probeJsFile(base, has) ?? (base.endsWith('.d.ts') ? probeJsFile(base.slice(0, -5), has) : null);
    if (direct) return { to: direct, exact: true };
    const m = /^(?:dist|build|lib|out|esm|cjs)\/(.*)$/.exec(clean);
    if (m) {
      const mapped = normalizePath(joinPath(pkg.dir, `src/${m[1]}`));
      const hit =
        mapped === null ? null : (probeJsFile(mapped, has) ?? (mapped.endsWith('.d.ts') ? probeJsFile(mapped.slice(0, -5), has) : null));
      if (hit) return { to: hit, exact: false };
    }
    return null;
  };

  const resolveWorkspace = (pkg: PackageInfo, sub: string): ResolvedTarget => {
    const hit = (to: string, exact: boolean): ResolvedTarget => ({ to, certainty: exact ? 'resolved' : 'heuristic', external: null });
    if (sub === '') {
      const j = pkg.json;
      const candidates = [
        ...exportsTargets(j.exports, '.'),
        ...(['source', 'module', 'main', 'types', 'typings'] as const).map(k => j[k]).filter((x): x is string => typeof x === 'string'),
      ];
      for (const c of candidates) {
        const r = probeInPackage(pkg, c);
        if (r) return hit(r.to, r.exact);
      }
      for (const fallback of ['src/index', 'index']) {
        const base = joinPath(pkg.dir, fallback);
        const f = probeJsFile(base, has);
        if (f) return hit(f, false);
      }
      return { to: null, certainty: 'unresolved', external: null };
    }
    for (const c of exportsTargets(pkg.json.exports, `./${sub}`)) {
      const r = probeInPackage(pkg, c);
      if (r) return hit(r.to, r.exact);
    }
    const direct = normalizePath(joinPath(pkg.dir, sub));
    const d = direct === null ? null : probeJsFile(direct, has);
    if (d) return hit(d, true);
    const viaSrc = normalizePath(joinPath(pkg.dir, `src/${sub}`));
    const s = viaSrc === null ? null : probeJsFile(viaSrc, has);
    if (s) return hit(s, false);
    return { to: null, certainty: 'unresolved', external: null };
  };

  // ---- JS/TS
  const matchPaths = (spec: string, paths: [string, string[]][]): { key: string; targets: string[] } | null => {
    let best: { key: string; targets: string[]; prefixLen: number } | null = null;
    for (const [key, targets] of paths) {
      const star = key.indexOf('*');
      if (star < 0) {
        if (key === spec) return { key, targets };
        continue;
      }
      const prefix = key.slice(0, star);
      const suffix = key.slice(star + 1);
      if (
        spec.length >= prefix.length + suffix.length &&
        spec.startsWith(prefix) &&
        spec.endsWith(suffix) &&
        (!best || prefix.length > best.prefixLen)
      ) {
        const captured = spec.slice(prefix.length, spec.length - suffix.length);
        best = { key, targets: targets.map(t => t.replace('*', captured)), prefixLen: prefix.length };
      }
    }
    return best ? { key: best.key, targets: best.targets } : null;
  };

  const resolveJs = (from: string, spec: string): ResolvedTarget[] => {
    if (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')) {
      const base = normalizePath(joinPath(dirOf(from), spec));
      const hit = base === null ? null : probeJsFile(base, has);
      if (!hit && ASSET_EXTS.has(extOf(spec))) return []; // stylesheets, images, json: not part of the code graph
      return [hit ? { to: hit, certainty: 'resolved', external: null } : { to: null, certainty: 'unresolved', external: null }];
    }
    if (spec.startsWith('/')) return [{ to: null, certainty: 'unresolved', external: null }];
    const cfg = nearestConfig(dirOf(from));
    let aliasMatched = false;
    if (cfg?.paths) {
      const m = matchPaths(spec, cfg.paths);
      if (m) {
        const found: string[] = [];
        for (const t of m.targets) {
          const base = normalizePath(joinPath(cfg.pathsBase, t));
          const f = base === null ? null : probeJsFile(base, has);
          if (f && !found.includes(f)) found.push(f);
        }
        if (found.length > 0) return [{ to: found[0], certainty: found.length === 1 ? 'resolved' : 'heuristic', external: null }];
        aliasMatched = m.key !== '*';
      }
    }
    if (cfg?.baseDir !== null && cfg?.baseDir !== undefined && !spec.startsWith('node:')) {
      const base = normalizePath(joinPath(cfg.baseDir, spec));
      const f = base === null ? null : probeJsFile(base, has);
      if (f) return [{ to: f, certainty: 'resolved', external: null }];
    }
    const pkgName = packageNameOf(spec);
    if (spec.startsWith('node:') || BUILTINS.has(spec) || BUILTINS.has(pkgName))
      return [{ to: null, certainty: 'resolved', external: pkgName }];
    const ws = workspaceByName.get(pkgName);
    if (ws) return [resolveWorkspace(ws, spec.slice(pkgName.length).replace(/^\//, ''))];
    const internalLooking = aliasMatched || /^(@\/|~\/|#|\$[A-Za-z]+\/)/.test(spec);
    if (internalLooking) {
      const stripped = spec.replace(/^(@\/|~\/)/, '');
      for (const root of ['', 'src']) {
        const f = probeJsFile(normalizePath(joinPath(root, stripped)) ?? '\u0000', has);
        if (f && /^(@\/|~\/)/.test(spec)) return [{ to: f, certainty: 'heuristic', external: null }];
      }
      return [{ to: null, certainty: 'unresolved', external: null }];
    }
    return [{ to: null, certainty: 'resolved', external: pkgName }];
  };

  // ---- Python
  const pyDirs = new Set<string>();
  const topDirs = new Set<string>();
  for (const f of fileSet) {
    if (!f.endsWith('.py')) continue;
    let d = dirOf(f);
    if (d) topDirs.add(d.split('/')[0]);
    while (d) {
      if (pyDirs.has(d)) break;
      pyDirs.add(d);
      d = dirOf(d);
    }
  }
  const topDirList = [...topDirs].sort().slice(0, 50);

  const pyModuleFile = (modPath: string): string | null => {
    if (modPath === '') return has('__init__.py') ? '__init__.py' : null;
    if (has(`${modPath}.py`)) return `${modPath}.py`;
    if (has(`${modPath}/__init__.py`)) return `${modPath}/__init__.py`;
    return null;
  };

  interface PyHit {
    to: string;
  }
  const pyTargetsAt = (root: string, parts: string[], names: string[], isFrom: boolean): PyHit[] => {
    const modPath = normalizePath(joinPath(root, parts.join('/'))) ?? '\u0000';
    const hits: PyHit[] = [];
    const add = (to: string | null): void => {
      if (to && !hits.some(h => h.to === to)) hits.push({ to });
    };
    const initOf = (d: string): string | null => (has(joinPath(d, '__init__.py')) ? joinPath(d, '__init__.py') : null);
    const moduleFile = parts.length === 0 ? initOf(modPath) : pyModuleFile(modPath);
    if (isFrom) {
      let allSub = names.length > 0;
      for (const n of names) {
        if (n === '*') {
          allSub = false;
          continue;
        }
        const sub = pyModuleFile(joinPath(modPath, n));
        if (sub) add(sub);
        else allSub = false;
      }
      if (!allSub) add(moduleFile);
    } else add(moduleFile);
    return hits;
  };

  const ownPackageRoot = (from: string): { root: string; viaInit: boolean } => {
    let dir = dirOf(from);
    let viaInit = false;
    while (dir && has(`${dir}/__init__.py`)) {
      dir = dirOf(dir);
      viaInit = true;
    }
    return { root: dir, viaInit };
  };

  const resolvePython = (from: string, ref: ImportRef): ResolvedTarget[] => {
    const spec = ref.specifier;
    const dots = /^\.*/.exec(spec)?.[0].length ?? 0;
    const parts = spec.slice(dots).split('.').filter(Boolean);
    const isFrom = ref.kind === 'python-from';
    const toTarget = (h: PyHit, certainty: Certainty): ResolvedTarget => ({
      to: h.to,
      certainty,
      external: null,
    });
    const dropSelf = (hits: PyHit[]): PyHit[] => (dots > 0 && parts.length === 0 ? hits.filter(h => h.to !== from) : hits);
    if (dots > 0) {
      let dir = dirOf(from);
      for (let i = 1; i < dots && dir !== null; i++) dir = dir === '' ? '' : dirOf(dir);
      const hits = dropSelf(pyTargetsAt(dir, parts, ref.names, isFrom));
      return hits.length > 0
        ? hits.map(h => toTarget(h, 'resolved'))
        : isFrom && parts.length === 0
          ? []
          : [{ to: null, certainty: 'unresolved', external: null }];
    }
    if (parts.length === 0) return [];
    const top = parts[0];
    const own = ownPackageRoot(from);
    const roots: { root: string; sure: boolean }[] = [{ root: '', sure: true }];
    if (own.root !== '') roots.push({ root: own.root, sure: own.viaInit });
    for (const r of ['src', ...topDirList]) if (!roots.some(x => x.root === r)) roots.push({ root: r, sure: false });
    let chosen: { hits: PyHit[]; sure: boolean } | null = null;
    let distinct = 0;
    for (const r of roots) {
      const hits = pyTargetsAt(r.root, parts, ref.names, isFrom);
      if (hits.length === 0) continue;
      distinct++;
      if (!chosen) chosen = { hits, sure: r.sure };
    }
    if (chosen) {
      const multi = distinct > 1 && roots.length > 1;
      const certainty: Certainty = chosen.sure && !multi && !isPythonStdlib(top) ? 'resolved' : 'heuristic';
      return chosen.hits.map(h => toTarget(h, certainty));
    }
    if (isPythonStdlib(top)) return [{ to: null, certainty: 'resolved', external: top }];
    const internalTop = roots.some(r => has(`${joinPath(r.root, top)}.py`) || pyDirs.has(joinPath(r.root, top)));
    if (internalTop) return [{ to: null, certainty: 'unresolved', external: null }];
    return [{ to: null, certainty: 'resolved', external: top }];
  };

  return {
    workspaces,
    resolve(from: string, ref: ImportRef): ResolvedTarget[] {
      return ref.language === 'python' ? resolvePython(from, ref) : resolveJs(from, ref.specifier);
    },
  };
}

// ---------------------------------------------------------------- legacy single-import resolution (parse.ts compatibility)

/**
 * Resolves one import against a set of known paths without any config knowledge, as the old parser did:
 * relative paths, '@/' and '~/' mapped to the root or src/, Python relative levels and the root/src/app layouts.
 */
export function resolveImportLegacy(from: string, spec: string, language: string, known: ReadonlySet<string>): string | null {
  const has: Has = p => known.has(p);
  if (language === 'Python') {
    const dots = /^\.*/.exec(spec)?.[0].length ?? 0;
    const mod = spec.slice(dots).replace(/\./g, '/');
    const bases: string[] = [];
    if (dots > 0) {
      let dir = dirOf(from);
      for (let i = 1; i < dots; i++) dir = dirOf(dir);
      bases.push(dir);
    } else bases.push('', 'src', 'app');
    for (const b of bases) {
      const p = [b, mod].filter(Boolean).join('/');
      for (const c of [`${p}.py`, `${p}/__init__.py`]) if (has(c)) return c;
    }
    return null;
  }
  let bases: string[];
  if (spec.startsWith('.')) bases = [normalizePath(joinPath(dirOf(from), spec)) ?? '\u0000'];
  else if (spec.startsWith('@/') || spec.startsWith('~/')) bases = [spec.slice(2), `src/${spec.slice(2)}`];
  else return null;
  for (const b of bases) {
    const hit = probeJsFile(b, has);
    if (hit) return hit;
  }
  return null;
}

// Dependency audit gate. Runs `npm audit --omit=dev --json` and fails on any high or critical advisory that is not listed in
// audit-allowlist.json (each entry has a reason and a review date; an expired entry fails the check again).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import console from 'node:console';
import process from 'node:process';
import { URL } from 'node:url';

const allow = JSON.parse(readFileSync(new URL('../audit-allowlist.json', import.meta.url), 'utf8')).accepted;
const today = new Date().toISOString().slice(0, 10);

let raw;
try {
  raw = execFileSync('npm', ['audit', '--omit=dev', '--json'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
    maxBuffer: 64 * 1024 * 1024,
  });
} catch (e) {
  raw = e.stdout; // npm audit exits non-zero when it finds anything; the JSON is still on stdout
  if (!raw) throw e;
}
const report = JSON.parse(raw);
if (report.error) {
  console.error('npm audit failed:', report.error.summary ?? JSON.stringify(report.error));
  process.exit(2);
}

const found = new Map(); // advisory id -> { severity, package, title }
for (const [name, v] of Object.entries(report.vulnerabilities ?? {})) {
  for (const via of v.via) {
    if (typeof via === 'string') continue;
    const id = /GHSA-[a-z0-9-]+/i.exec(via.url ?? '')?.[0];
    if (id && (via.severity === 'high' || via.severity === 'critical'))
      found.set(id, { severity: via.severity, package: name, title: via.title });
  }
}

const accepted = new Map(allow.map(a => [a.id, a]));
const problems = [];
for (const [id, f] of found) {
  const a = accepted.get(id);
  if (!a) problems.push(`NEW ${f.severity} advisory ${id} in ${f.package}: ${f.title}`);
  else if (a.reviewBy < today) problems.push(`EXPIRED exception ${id} (review date ${a.reviewBy} has passed): ${f.title}`);
}
for (const id of accepted.keys())
  if (!found.has(id)) console.log(`note: ${id} is allow-listed but no longer reported; remove it from audit-allowlist.json`);

console.log(
  `high/critical production advisories: ${found.size}, accepted with a reason: ${[...found.keys()].filter(i => accepted.has(i)).length}`,
);
if (problems.length) {
  for (const p of problems) console.error(p);
  process.exit(1);
}

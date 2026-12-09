import { readFileSync } from 'node:fs';
export function slug(s: string): string {
  return s.toLowerCase().replace(/\s+/g, '-');
}
export const readText = (p: string): string => readFileSync(p, 'utf8');

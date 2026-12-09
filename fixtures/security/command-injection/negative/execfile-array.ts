import { execFile } from 'child_process';

export function log(branch: string) {
  execFile('git', ['log', branch], (err, out) => console.log(out));
}

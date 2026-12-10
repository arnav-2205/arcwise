import { spawn } from 'child_process';

export function run(cmd: string, args: string[]) {
  return spawn(cmd, args, { shell: true });
}

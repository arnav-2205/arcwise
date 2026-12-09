import { exec } from './queue';

export function enqueue(job: string) {
  exec('run ' + job);
}

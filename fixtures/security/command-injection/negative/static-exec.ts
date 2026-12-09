import { execSync } from 'node:child_process';

export const head = () => execSync('git rev-parse HEAD').toString();
export const listing = () => execSync('ls -la', { shell: '/bin/sh' }).toString();

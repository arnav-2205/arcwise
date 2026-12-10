import { slug } from './util.js';
export class Logger {
  log(msg: string): void {
    console.log(slug(msg));
  }
}

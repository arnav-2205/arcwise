import fs from 'fs';
import path from 'path';

export function handler(req, res) {
  const p = path.join('/data', req.query.file as string);
  res.send(fs.readFileSync(p));
}

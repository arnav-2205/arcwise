import fs from 'fs';
import path from 'path';

export function handler(req, res) {
  res.send(fs.readFileSync(path.join('/data', path.basename(req.query.file))));
}

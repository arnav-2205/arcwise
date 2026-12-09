import fs from 'fs';
import path from 'path';

const root = path.resolve('/data');

export function handler(req, res) {
  const full = path.resolve(root, req.query.name);
  if (!full.startsWith(root + path.sep)) return res.status(400).end();
  res.send(fs.readFileSync(full));
}

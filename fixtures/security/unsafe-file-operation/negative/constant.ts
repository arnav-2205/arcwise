import fs from 'fs';
import path from 'path';

export const config = () => fs.readFileSync(path.join(__dirname, 'data.json'), 'utf8');
export const page = (req, res) => res.sendFile(req.params.name, { root: '/srv/public' });

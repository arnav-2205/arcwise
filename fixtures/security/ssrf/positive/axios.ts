import axios from 'axios';

export async function proxy(req, res) {
  const r = await axios.get(req.query.target as string);
  res.send(r.data);
}

const allowedHosts = ['a.example.com'];

export async function proxy(req) {
  const u = req.query.u as string;
  if (!allowedHosts.includes(new URL(u).hostname)) throw new Error('blocked');
  return fetch(u);
}

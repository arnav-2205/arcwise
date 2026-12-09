export function handler(req, res) {
  res.sendFile(req.params.name);
}

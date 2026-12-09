export async function item(req) {
  const id = req.params.id;
  const r = await fetch(`https://api.example.com/items/${id}`);
  return r.json();
}
export const health = () => fetch('https://api.example.com/health');

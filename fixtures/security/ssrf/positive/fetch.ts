export async function GET(req: Request) {
  const target = new URL(req.url).searchParams.get('u')!;
  const r = await fetch(target);
  return new Response(await r.text());
}

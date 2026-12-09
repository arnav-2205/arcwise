export function run(p: Promise<void>) {
  p.catch(() => {});
}

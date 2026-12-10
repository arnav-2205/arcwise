export function build(body: string) {
  const fn = new Function('a', body);
  return fn(1);
}

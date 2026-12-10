async function save(x: string): Promise<void> {
  await Promise.resolve(x);
}

export function run() {
  save('a');
}

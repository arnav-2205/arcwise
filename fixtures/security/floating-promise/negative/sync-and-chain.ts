function record(x: string): void {
  console.log(x);
}

async function flush(x: string): Promise<void> {
  await Promise.resolve(x);
}

export function run(list: string[]) {
  record('a');
  list.forEach(item => flush(item));
  const pending = flush('b');
  return pending;
}

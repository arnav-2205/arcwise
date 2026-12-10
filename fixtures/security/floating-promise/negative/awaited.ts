async function persist(x: string): Promise<void> {
  await Promise.resolve(x);
}

export async function run() {
  await persist('a');
  void persist('b');
  persist('c').catch(console.error);
  return persist('d');
}

async function load(x: string): Promise<string> {
  return x;
}

export interface Store {
  load(x: string): Promise<string>;
}

export async function all() {
  return Promise.all([
    load('a'),
    load('b'),
  ]);
}

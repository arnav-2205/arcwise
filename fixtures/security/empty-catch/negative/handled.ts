export function run(risky: () => void) {
  try {
    risky();
  } catch (e) {
    console.error(e);
    throw e;
  }
}

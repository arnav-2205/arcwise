export function run(risky: () => void) {
  try {
    risky();
  } catch (e) {}
}

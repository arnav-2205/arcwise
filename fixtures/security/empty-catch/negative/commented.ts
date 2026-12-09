export function warm(cache: () => void) {
  try {
    cache();
  } catch (e) { /* best-effort cache warm-up: failure is harmless */ }
  // catch (e) {}
}

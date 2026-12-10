export function later(id: string, poll: () => void) {
  setTimeout(() => poll(), 100);
  setTimeout(poll, 100);
  setInterval(poll, 1000);
}

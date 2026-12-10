export function later(id: string) {
  setTimeout('doWork(' + id + ')', 100);
}

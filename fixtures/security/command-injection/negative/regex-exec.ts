export function firstWord(text: string, pattern: string) {
  const re = new RegExp(pattern);
  return re.exec(text);
}

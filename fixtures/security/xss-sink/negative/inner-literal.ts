export function reset(el: HTMLElement) {
  el.innerHTML = 'literal';
  el.innerHTML = '';
  const html = el.innerHTML;
  return html;
}

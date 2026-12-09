import DOMPurify from 'dompurify';

export function show(el: HTMLElement, html: string) {
  el.innerHTML = DOMPurify.sanitize(html);
}

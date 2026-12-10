export function Post({ html }: { html: string }) {
  return <div dangerouslySetInnerHTML={{ __html: html }} />;
}

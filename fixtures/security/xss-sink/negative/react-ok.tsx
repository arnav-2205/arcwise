export function Post({ html }: { html: string }) {
  return (
    <div>
      <hr dangerouslySetInnerHTML={{ __html: '<hr/>' }} />
      <p>{html}</p>
    </div>
  );
}

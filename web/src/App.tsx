/**
 * Shell only. The graph mounts in Task 3; this exists so the workspace builds and the
 * palette can be seen.
 */
export function App(): JSX.Element {
  return (
    <>
      <div className="grain" />
      <div style={{ padding: 28, fontSize: 13, color: 'var(--ink-2)' }}>
        <strong style={{ color: 'var(--sage)', letterSpacing: '.14em' }}>GRAPHLD</strong>
        <p style={{ marginTop: 10 }}>Workspace up. Constellation lands in Task 3.</p>
      </div>
    </>
  );
}

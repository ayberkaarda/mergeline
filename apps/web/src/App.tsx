import { normalizeTitle } from '@mergeline/editor';
import { appInfo } from './appInfo';

export function App() {
  return (
    <main className="shell">
      <h1>{appInfo.name}</h1>
      <p className="tagline">{appInfo.tagline}</p>
      <p className="muted">
        Workspace skeleton. First document: <strong>{normalizeTitle('')}</strong>
      </p>
    </main>
  );
}

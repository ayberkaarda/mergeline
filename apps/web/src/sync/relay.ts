/** Where the relay lives: the app is always served from the same origin (Vite proxy, nginx). */

export function roomUrl(
  docId: string,
  location: Pick<Location, 'protocol' | 'host'> = window.location,
) {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}/rooms/${encodeURIComponent(docId)}`;
}

/** Asks the relay for a room token (demo issuance, see docs/protocol.md). */
export async function fetchRoomToken(docId: string): Promise<string> {
  const response = await fetch('/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ docId }),
  });
  if (!response.ok) throw new Error(`token request failed with ${response.status}`);
  const body = (await response.json()) as { token?: unknown };
  if (typeof body.token !== 'string') throw new Error('token response without a token');
  return body.token;
}

const COLORS = ['#7cc4ff', '#7ee0a1', '#f2c46d', '#ff9ecf', '#b69cff', '#ffa86b'];

/** A display identity for this tab, shown to collaborators through awareness. */
export function createIdentity(random: () => number = Math.random): {
  name: string;
  color: string;
} {
  const number = Math.floor(random() * 9000) + 1000;
  return { name: `Guest ${number}`, color: COLORS[Math.floor(random() * COLORS.length)]! };
}

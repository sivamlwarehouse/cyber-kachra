/**
 * Browser side of contributor identity. The server issues a signed token the first time this
 * browser reports or checks something; it is kept in localStorage (or in memory if storage is
 * blocked) and sent with every contribution. It identifies a browser, not a person.
 */
const KEY = 'cyber_kachra_contributor_token';

let memoryToken: string | null = null;
let inflight: Promise<string> | null = null;

function readStored(): string | null {
  try {
    return localStorage.getItem(KEY) || memoryToken;
  } catch {
    return memoryToken;
  }
}

function store(token: string): void {
  memoryToken = token;
  try {
    localStorage.setItem(KEY, token);
  } catch {
    // Storage blocked (private mode): the in-memory token lasts for this session.
  }
}

export function clearContributorToken(): void {
  memoryToken = null;
  try {
    localStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}

async function register(): Promise<string> {
  const res = await fetch('/api/contributors', { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || typeof data.contributor_token !== 'string') {
    throw new Error(data.error || 'Could not set up your contributor identity. Please try again.');
  }
  store(data.contributor_token);
  return data.contributor_token;
}

export async function getContributorToken(): Promise<string> {
  const existing = readStored();
  if (existing) return existing;
  inflight ??= register().finally(() => {
    inflight = null;
  });
  return inflight;
}

/**
 * POSTs JSON with this browser's contributor token. If the server says the token is invalid
 * (for example the signing key changed), it gets a fresh identity and retries once.
 */
export async function postAsContributor(url: string, body: Record<string, unknown>): Promise<Response> {
  const send = async () =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, contributor_token: await getContributorToken() }),
    });

  const res = await send();
  if (res.status !== 401) return res;
  const data = await res.clone().json().catch(() => ({}));
  if (data.code !== 'identity_invalid') return res;
  clearContributorToken();
  return send();
}

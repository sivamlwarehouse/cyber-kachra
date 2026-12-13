import crypto from 'crypto';

/**
 * Contributor identity.
 *
 * Until now the browser invented its own "device hash", so anyone could mint unlimited identities
 * and fake the 3-vote cleanup rule. Identities are now issued by the server: the token is the
 * contributor id plus an HMAC signature, so it cannot be forged, and the issue time is embedded in
 * the id so the server knows how old the identity is without a database lookup.
 *
 * A status vote only counts once the identity is at least CONTRIBUTOR_TRUST_HOURS old (default 24),
 * so a script that registers three identities and votes immediately cannot change a site's state.
 * This is a speed bump, not proof of personhood: the registration rate limit and reputation (later
 * phases) are what make farming identities expensive.
 */

const DOMAIN = 'cyber-kachra-contributor-v1';
const DEV_SECRET = 'dev-only-contributor-secret';

export interface ContributorIdentity {
  id: string;
  issuedAt: number;
}

function secret(): string {
  const explicit = process.env.CONTRIBUTOR_SECRET?.trim();
  if (explicit) return explicit;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  // Derive from a secret that is already required in production, so no extra setup is needed.
  if (serviceKey) return crypto.createHmac('sha256', serviceKey).update(DOMAIN).digest('hex');
  if (process.env.VERCEL || process.env.NODE_ENV === 'production') {
    throw new Error('Contributor identities need SUPABASE_SERVICE_ROLE_KEY or CONTRIBUTOR_SECRET.');
  }
  return DEV_SECRET;
}

function sign(id: string): string {
  return crypto.createHmac('sha256', secret()).update(`${DOMAIN}:${id}`).digest('base64url');
}

export function issueContributor(now = Date.now()): { id: string; token: string } {
  const id = `c-${now.toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
  return { id, token: `${id}.${sign(id)}` };
}

/** Returns the identity if the token is genuine, otherwise null. */
export function verifyContributorToken(token: unknown): ContributorIdentity | null {
  if (typeof token !== 'string' || token.length > 120) return null;
  const dot = token.indexOf('.');
  if (dot < 0) return null;
  const id = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const match = /^c-([0-9a-z]{6,12})-[0-9a-f]{12}$/.exec(id);
  if (!match) return null;
  const expected = sign(id);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const issuedAt = parseInt(match[1], 36);
  if (!Number.isFinite(issuedAt)) return null;
  return { id, issuedAt };
}

export function trustMinAgeMs(): number {
  const raw = process.env.CONTRIBUTOR_TRUST_HOURS;
  const hours = raw === undefined || raw === '' ? 24 : Number(raw);
  return (Number.isFinite(hours) && hours >= 0 ? hours : 24) * 3600 * 1000;
}

/** Trusted identities are old enough that their status votes count. */
export function isTrusted(identity: ContributorIdentity, now = Date.now()): boolean {
  return now - identity.issuedAt >= trustMinAgeMs();
}

/**
 * Trust check for an id that was already verified when its action was recorded (for example the
 * contributor id stored on a past vote). Ids from before server-issued identities do not match
 * the format and are never trusted.
 */
export function isTrustedContributorId(id: string, now = Date.now()): boolean {
  const match = /^c-([0-9a-z]{6,12})-[0-9a-f]{12}$/.exec(id);
  if (!match) return false;
  const issuedAt = parseInt(match[1], 36);
  return Number.isFinite(issuedAt) && isTrusted({ id, issuedAt }, now);
}

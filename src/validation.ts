import {
  COMPLAINT_TYPE_OPTIONS,
  SEVERITY_OPTIONS,
  WASTE_TYPE_OPTIONS,
  type ComplaintType,
  type Severity,
  type WasteType,
} from './i18n/report-options';

export const MAX_IMAGE_BYTES = 400 * 1024;
export const MAX_TEXT_CHARS = 500;
export const MAX_ADDRESS_CHARS = 200;

export const DUMP_STATUSES = ['active', 'pending_verification', 'resolved'] as const;
export const VOTE_TYPES = ['still_exists', 'cleaned'] as const;

const DATA_URL_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const DEVICE_HASH_RE = /^[A-Za-z0-9_-]{8,64}$/;

export class ValidationError extends Error {}

export function estimateBase64Bytes(base64: string): number {
  return Math.ceil((base64.length * 3) / 4);
}

export function parseDeviceHash(value: unknown): string {
  if (typeof value !== 'string' || !DEVICE_HASH_RE.test(value)) {
    throw new ValidationError('Invalid device_hash');
  }
  return value;
}

export function parseCoordinate(value: unknown, name: 'lat' | 'lng'): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  const limit = name === 'lat' ? 90 : 180;
  if (!Number.isFinite(n) || Math.abs(n) > limit) {
    throw new ValidationError(`Invalid ${name}`);
  }
  return n;
}

/** Accepts only inline jpeg/png/webp data URLs under the size limit. */
export function parseImageDataUrl(value: unknown): string {
  if (typeof value !== 'string') throw new ValidationError('image_url must be an image data URL');
  const match = DATA_URL_RE.exec(value);
  if (!match) throw new ValidationError('image_url must be a jpeg, png or webp data URL');
  if (estimateBase64Bytes(match[2]) > MAX_IMAGE_BYTES) {
    throw new ValidationError(
      'Photo too large after compression. Please retake closer or choose a smaller image.',
    );
  }
  return value;
}

/** Splits a validated image data URL into its mime type and bytes. */
export function decodeImageDataUrl(dataUrl: string): { mime: string; buffer: Buffer } {
  const match = DATA_URL_RE.exec(dataUrl);
  if (!match) throw new ValidationError('image_url must be a jpeg, png or webp data URL');
  return { mime: `image/${match[1]}`, buffer: Buffer.from(match[2], 'base64') };
}

export const LOCATION_SOURCES = ['device', 'manual'] as const;
export type LocationSource = (typeof LOCATION_SOURCES)[number];

/** Anything other than an explicit 'device' is treated as a hand-placed pin. */
export function parseLocationSource(value: unknown): LocationSource {
  return value === 'device' ? 'device' : 'manual';
}

export function parseText(value: unknown, max: number, name: string): string {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') throw new ValidationError(`${name} must be text`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new ValidationError(`${name} is too long (max ${max} characters)`);
  return trimmed;
}

function parseOneOf<T extends string>(value: unknown, options: readonly T[], fallback: T, name: string): T {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string' || !(options as readonly string[]).includes(value)) {
    throw new ValidationError(`Invalid ${name}`);
  }
  return value as T;
}

export const parseSeverity = (v: unknown): Severity =>
  parseOneOf(v, SEVERITY_OPTIONS, 'moderate', 'severity');
export const parseComplaintType = (v: unknown): ComplaintType =>
  parseOneOf(v, COMPLAINT_TYPE_OPTIONS, 'public_place', 'complaint_type');
export const parseWasteType = (v: unknown): WasteType =>
  parseOneOf(v, WASTE_TYPE_OPTIONS, 'mixed', 'waste_type');

export function parseDumpStatus(value: unknown): (typeof DUMP_STATUSES)[number] {
  if (typeof value !== 'string' || !(DUMP_STATUSES as readonly string[]).includes(value)) {
    throw new ValidationError('Invalid status');
  }
  return value as (typeof DUMP_STATUSES)[number];
}

export function parseVoteType(value: unknown): (typeof VOTE_TYPES)[number] | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !(VOTE_TYPES as readonly string[]).includes(value)) {
    throw new ValidationError('Invalid vote_type');
  }
  return value as (typeof VOTE_TYPES)[number];
}

export function parseId(value: unknown, name = 'id'): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(value)) {
    throw new ValidationError(`Invalid ${name}`);
  }
  return value;
}

/** Simple fixed-window limiter. In-memory, so per serverless instance: a speed bump, not a guarantee. */
export function createRateLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return function allow(key: string, now = Date.now()): boolean {
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    }
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= limit;
  };
}

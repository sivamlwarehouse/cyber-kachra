import dotenv from 'dotenv';
import crypto from 'crypto';
import express from 'express';
import path from 'path';
import { Dump, EventRecord, VerificationLog } from './types';
import { getWardForCoord, isAcceptableReportLocation } from './ghmc/ward-lookup';
import { getConstituencyForCoord, getDistanceMeters, wards, constituencies } from './wards_constituencies';
import {
  deleteDump,
  deleteReport,
  deleteVerification,
  ensureSeedData,
  getActiveDumps,
  getAllDumps,
  getAllReports,
  getDumpById,
  getEvents,
  getFullState,
  getVerificationsForDump,
  hasRecentVote,
  insertDump,
  insertEvent,
  insertReport,
  insertVerification,
  updateDump,
  upsertContributor,
} from './db/repository';
import { PhotoStorageError, storePhoto } from './db/storage';
import {
  isTrusted,
  isTrustedContributorId,
  issueContributor,
  verifyContributorToken,
  type ContributorIdentity,
} from './contributors';
import {
  ValidationError,
  createRateLimiter,
  parseComplaintType,
  parseCoordinate,
  parseDumpStatus,
  parseId,
  parseImageDataUrl,
  parseLocationSource,
  parseSeverity,
  parseText,
  parseVoteType,
  parseWasteType,
  MAX_ADDRESS_CHARS,
  MAX_TEXT_CHARS,
} from './validation';

dotenv.config({ path: '.env.local' });
dotenv.config();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const IS_PRODUCTION = Boolean(process.env.VERCEL) || process.env.NODE_ENV === 'production';

/** Distance within which a new photo is merged straight into an existing site. */
const AUTO_MERGE_METERS = 40;
/** Distance within which we ask the citizen whether it is the same site. */
const SOFT_CATCH_METERS = 75;
/** A status vote (still there / cleaned) must come from this close to the site. */
const VOTE_MAX_DISTANCE_METERS = 150;
/** Adding a photo without changing status may come from a little further away. */
const EVIDENCE_MAX_DISTANCE_METERS = 500;

export async function bootstrap(): Promise<void> {
  try {
    await ensureSeedData();
    console.log('Database ready.');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('Database startup failed:', message);
    if (
      message.includes('timeout') ||
      message.includes('Connection terminated') ||
      message.includes('ENOTFOUND') ||
      message.includes('fetch failed')
    ) {
      console.error(
        'Supabase may be paused or unreachable. Restore the project in Supabase Dashboard, or remove SUPABASE_URL to use in-memory storage locally.',
      );
    }
  }
}

function setupProductionStatic(): void {
  if (process.env.VERCEL || process.env.NODE_ENV === 'production') {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get(/^(?!\/api).*/, (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }
}

// ── Middleware ─────────────────────────────────────────────────────────────

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=()');
  next();
});

app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// 400 KB of image is ~540 KB of base64; leave headroom for the rest of the JSON.
app.use(express.json({ limit: '1mb' }));

const HOUR_MS = 60 * 60 * 1000;
const reportLimiter = createRateLimiter(Number(process.env.REPORT_RATE_LIMIT) || 10, HOUR_MS);
const updateLimiter = createRateLimiter(Number(process.env.UPDATE_RATE_LIMIT) || 30, HOUR_MS);
const registerLimiter = createRateLimiter(Number(process.env.REGISTER_RATE_LIMIT) || 10, HOUR_MS);
const adminLoginLimiter = createRateLimiter(5, 15 * 60 * 1000);

function limit(limiter: (key: string) => boolean, message: string): express.RequestHandler {
  return (req, res, next) => {
    if (!limiter(req.ip ?? 'unknown')) {
      return res.status(429).json({ error: message });
    }
    next();
  };
}

let bootPromise: Promise<void> | null = null;
app.use(async (_req, _res, next) => {
  bootPromise ??= bootstrap();
  try {
    await bootPromise;
    next();
  } catch (err) {
    next(err);
  }
});

class IdentityError extends Error {}

/** Reads and verifies the signed contributor token from a request body. */
function requireContributor(body: Record<string, unknown>): ContributorIdentity {
  const identity = verifyContributorToken(body.contributor_token);
  if (!identity) throw new IdentityError('Your contributor identity is missing or invalid.');
  return identity;
}

function handleDbError(res: express.Response, err: unknown, fallback = 'Database error') {
  if (err instanceof IdentityError) {
    return res.status(401).json({ error: err.message, code: 'identity_invalid' });
  }
  if (err instanceof PhotoStorageError) {
    return res.status(502).json({ error: err.message });
  }
  if (err instanceof ValidationError) {
    return res.status(400).json({ error: err.message });
  }
  console.error(err);
  // Never leak database internals to the browser in production.
  const message = !IS_PRODUCTION && err instanceof Error ? err.message : fallback;
  res.status(500).json({ error: message });
}

// ── Admin auth ─────────────────────────────────────────────────────────────

/** No default password: if ADMIN_PASSWORD is unset, admin access is disabled. */
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD?.trim() || '';
const ADMIN_SECRET = process.env.ADMIN_TOKEN_SECRET?.trim() || ADMIN_PASSWORD;

function adminEnabled(): boolean {
  return ADMIN_PASSWORD.length > 0;
}

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function makeAdminToken(): string {
  const payload = String(Date.now());
  const sig = crypto.createHmac('sha256', ADMIN_SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifyAdminToken(token: string): boolean {
  if (!adminEnabled()) return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  const age = Date.now() - Number(payload);
  if (!Number.isFinite(age) || age < 0 || age > 24 * 3600 * 1000) return false;
  const expected = crypto.createHmac('sha256', ADMIN_SECRET).update(payload).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
}

function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  const header = req.headers.authorization;
  const token = typeof header === 'string' && header.startsWith('Bearer ')
    ? header.slice(7)
    : req.headers['x-admin-token'];
  if (typeof token !== 'string' || !verifyAdminToken(token)) {
    return res.status(401).json({ error: 'Admin authentication required' });
  }
  next();
}

// ── Shared helpers ─────────────────────────────────────────────────────────

const newId = (prefix: string) =>
  `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

function logEvent(
  type: string,
  entityId: string,
  actor: string | null,
  payload: Record<string, unknown> = {},
): Promise<void> {
  const event: EventRecord = {
    id: newId('ev'),
    type,
    entity: 'site',
    entity_id: entityId,
    actor,
    payload,
    created_at: new Date().toISOString(),
  };
  return insertEvent(event);
}

async function applyVoteToDump(
  dump: Dump,
  id: string,
  vote_type: VerificationLog['vote_type'],
): Promise<Dump> {
  if (vote_type === 'still_exists') {
    const updates: Partial<Dump> = {
      confidence_score: Math.min(100, dump.confidence_score + 10),
    };
    if (dump.status === 'pending_verification') {
      updates.status = 'active';
    }
    return updateDump(id, updates);
  }

  const updates: Partial<Dump> = {};
  if (dump.status === 'active') {
    updates.status = 'pending_verification';
  }

  const verifications = await getVerificationsForDump(id);
  const recentCleanedVotes = verifications.filter(
    (v) =>
      v.vote_type === 'cleaned' &&
      Date.now() - new Date(v.created_at).getTime() < 12 * 3600 * 1000,
  );
  // Only votes from established identities count; brand-new or legacy identities are recorded but ignored.
  const uniqueHashes = new Set(
    recentCleanedVotes.filter((v) => isTrustedContributorId(v.device_hash)).map((v) => v.device_hash),
  );

  if (uniqueHashes.size >= 3) {
    updates.status = 'resolved';
    updates.resolved_at = new Date().toISOString();
    updates.confidence_score = 0;
  }

  if (Object.keys(updates).length > 0) {
    return updateDump(id, updates);
  }
  return dump;
}

interface ReportInput {
  image_url: string;
  citizen_text: string;
  severity: string;
  complaint_type: string;
  waste_type: string;
  device_hash: string;
  location_source: 'device' | 'manual';
}

/** Attach a new photo + report to an existing site. */
async function mergeReportIntoDump(dump: Dump, input: ReportInput): Promise<Dump> {
  const photo = await storePhoto(input.image_url);
  const updatedDump = await updateDump(dump.id, {
    photos: [...dump.photos, photo],
    confidence_score: Math.min(100, dump.confidence_score + 5),
  });
  await insertReport({
    id: newId('rep'),
    dump_id: dump.id,
    image_url: photo,
    citizen_text: input.citizen_text,
    severity: input.severity,
    complaint_type: input.complaint_type,
    waste_type: input.waste_type,
    device_hash: input.device_hash,
    location_source: input.location_source,
    created_at: new Date().toISOString(),
  });
  await logEvent('report_merged', dump.id, input.device_hash, { location_source: input.location_source });
  return updatedDump;
}

// ── Public API ─────────────────────────────────────────────────────────────

// Issue a signed contributor identity. The browser keeps the token and sends it with every report or check.
app.post(
  '/api/contributors',
  limit(registerLimiter, 'Too many new identities from this network. Please try again later.'),
  async (_req, res) => {
    try {
      const { id, token } = issueContributor();
      await upsertContributor(id, new Date().toISOString());
      res.status(201).json({ contributor_token: token });
    } catch (err) {
      handleDbError(res, err, 'Failed to create contributor identity');
    }
  },
);

// Health check: reports whether the database is reachable (no internals exposed).
app.get('/api/health', async (_req, res) => {
  try {
    await getActiveDumps();
    res.json({ ok: true });
  } catch (err) {
    console.error('[health] database check failed:', err instanceof Error ? err.message : err);
    res.status(503).json({ ok: false });
  }
});

// 1. GET ALL ACTIVE AND RECENTLY RESOLVED DUMPS
app.get('/api/dumps', async (_req, res) => {
  try {
    const dumps = await getAllDumps();
    res.json(dumps);
  } catch (err) {
    handleDbError(res, err, 'Failed to load dumps');
  }
});

// 1b. RESOLVE GHMC WARD + ZONE FROM COORDINATES
// Public timeline for one site (the "public clock" starts here).
app.get('/api/dumps/:id/events', async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const events = await getEvents('site', id, 100);
    // The actor is an internal pseudonymous id; show only what the public timeline needs.
    res.json(events.map(({ type, payload, created_at }) => ({ type, payload, created_at })));
  } catch (err) {
    handleDbError(res, err, 'Failed to load site timeline');
  }
});

app.get('/api/resolve-location', (req, res) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ error: 'lat and lng query parameters are required' });
    }
    if (!isAcceptableReportLocation(lat, lng)) {
      return res.status(400).json({ error: 'Coordinates are outside Greater Hyderabad bounds.' });
    }
    const ward = getWardForCoord(lat, lng);
    const constituency = getConstituencyForCoord(lat, lng);
    res.json({
      ward_id: ward.id,
      ward_number: ward.ward_number,
      ward_name: ward.name,
      zone: ward.zone,
      constituency_id: constituency.id,
      constituency_name: constituency.name,
    });
  } catch (err) {
    handleDbError(res, err, 'Failed to resolve location');
  }
});

// 1c. GHMC WARD METADATA (lightweight list for filters)
app.get('/api/wards', (_req, res) => {
  res.json(wards);
});

// 2. REPORT / CREATE DUMP WITH SOFT CATCH AND HARD MERGE LOGIC
app.post(
  '/api/dumps',
  limit(reportLimiter, 'Too many reports from this network. Please try again later.'),
  async (req, res) => {
    try {
      const body = req.body ?? {};
      const lat = parseCoordinate(body.lat, 'lat');
      const lng = parseCoordinate(body.lng, 'lng');
      const contributor = requireContributor(body);
      const device_hash = contributor.id;
      const image_url = parseImageDataUrl(body.image_url);
      const location_source = parseLocationSource(body.location_source);
      const input: ReportInput = {
        image_url,
        device_hash,
        location_source,
        citizen_text: parseText(body.citizen_text, MAX_TEXT_CHARS, 'citizen_text'),
        severity: parseSeverity(body.severity),
        complaint_type: parseComplaintType(body.complaint_type),
        waste_type: parseWasteType(body.waste_type),
      };
      const address_text = parseText(body.address_text, MAX_ADDRESS_CHARS, 'address_text');
      const force_new = body.force_new === true;
      const merge_into = body.merge_into == null ? null : parseId(body.merge_into, 'merge_into');

      if (!isAcceptableReportLocation(lat, lng)) {
        return res.status(400).json({ error: 'Reports must be within Greater Hyderabad municipal limits.' });
      }

      // The citizen confirmed "yes, same site": merge into that dump, but only if it is really nearby.
      if (merge_into) {
        const target = await getDumpById(merge_into);
        if (!target || target.status === 'resolved') {
          return res.status(404).json({ error: 'That site is no longer open. Please submit again.' });
        }
        const dist = getDistanceMeters(lat, lng, target.lat, target.lng);
        if (dist > SOFT_CATCH_METERS) {
          return res.status(400).json({ error: 'That site is too far from your pin to merge.' });
        }
        const merged = await mergeReportIntoDump(target, input);
        return res.json({
          action: 'merged_silently',
          message: `Your photo was added to an existing report ${dist.toFixed(0)}m away. Thank you!`,
          dump: merged,
        });
      }

      const ward = getWardForCoord(lat, lng);
      const constituency = getConstituencyForCoord(lat, lng);
      const activeDumps = await getActiveDumps();

      let closestDump: Dump | null = null;
      let minDistance = Infinity;

      for (const d of activeDumps) {
        const dist = getDistanceMeters(lat, lng, d.lat, d.lng);
        if (dist < minDistance) {
          minDistance = dist;
          closestDump = d;
        }
      }

      // Hard auto-merge (0 - 40m)
      if (closestDump && minDistance <= AUTO_MERGE_METERS && !force_new) {
        const merged = await mergeReportIntoDump(closestDump, input);
        return res.json({
          action: 'merged_silently',
          message: `Your photo was added to an existing report ${minDistance.toFixed(0)}m away. Thank you!`,
          dump: merged,
        });
      }

      // Soft catch prompt (40 - 75m)
      if (closestDump && minDistance > AUTO_MERGE_METERS && minDistance <= SOFT_CATCH_METERS && !force_new) {
        return res.json({
          action: 'soft_catch_prompt',
          distance: minDistance,
          existing_dump: closestDump,
          message: `We found an active report ${minDistance.toFixed(0)}m away. Is it the same site?`,
        });
      }

      // New creation (> 75m or force_new)
      const dumpId = newId('dump');
      const photo = await storePhoto(image_url);
      const newDump = await insertDump({
        id: dumpId,
        lat,
        lng,
        address_text: address_text || `Near ${ward.name} Ward, ${constituency.name} Constituency`,
        ward_id: ward.id,
        constituency_id: constituency.id,
        status: 'active',
        confidence_score: 50,
        created_at: new Date().toISOString(),
        resolved_at: null,
        photos: [photo],
      });

      await insertReport({
        id: newId('rep'),
        dump_id: dumpId,
        image_url: photo,
        citizen_text: input.citizen_text,
        severity: input.severity,
        complaint_type: input.complaint_type,
        waste_type: input.waste_type,
        device_hash,
        location_source,
        created_at: new Date().toISOString(),
      });
      await logEvent('site_created', dumpId, device_hash, {
        location_source,
        ward_id: ward.id,
        constituency_id: constituency.id,
      });

      res.json({
        action: 'created_new',
        message: 'Your report is now on the public map. Thank you for making Hyderabad cleaner!',
        dump: newDump,
      });
    } catch (err) {
      handleDbError(res, err, 'Failed to create dump report');
    }
  },
);

// 3. DOCUMENT DUMP — photo + GPS + optional status update (ward member flow)
app.post(
  '/api/dumps/:id/document',
  limit(updateLimiter, 'Too many updates from this network. Please try again later.'),
  async (req, res) => {
    try {
      const id = parseId(req.params.id);
      const body = req.body ?? {};
      const image_url = parseImageDataUrl(body.image_url);
      const contributor = requireContributor(body);
      const device_hash = contributor.id;
      const trusted = isTrusted(contributor);
      const lat = parseCoordinate(body.lat, 'lat');
      const lng = parseCoordinate(body.lng, 'lng');
      const vote_type = parseVoteType(body.vote_type);

      const dump = await getDumpById(id);
      if (!dump) {
        return res.status(404).json({ error: 'Dump not found' });
      }

      if (dump.status === 'resolved') {
        return res.status(400).json({ error: 'Dump is already resolved' });
      }

      // Status votes change what the public sees, so they need to come from close to the site.
      const maxDistance = vote_type ? VOTE_MAX_DISTANCE_METERS : EVIDENCE_MAX_DISTANCE_METERS;
      const distance = getDistanceMeters(lat, lng, dump.lat, dump.lng);
      if (distance > maxDistance) {
        return res.status(400).json({
          error: `You appear to be ${Math.round(distance)}m from this site. Move within ${maxDistance}m and enable GPS.`,
        });
      }

      const photo = await storePhoto(image_url);
      let updatedDump = await updateDump(id, { photos: [...dump.photos, photo] });

      await insertReport({
        id: newId('rep'),
        dump_id: id,
        image_url: photo,
        citizen_text: vote_type === 'cleaned'
          ? 'Cleanup documented on site'
          : vote_type === 'still_exists'
            ? 'Dump still present — field verification'
            : 'Additional site photo',
        severity: 'moderate',
        complaint_type: 'public_place',
        waste_type: 'mixed',
        device_hash,
        location_source: 'device',
        created_at: new Date().toISOString(),
      });

      let message = 'Photo added to this dump site.';

      if (vote_type) {
        const alreadyVoted = await hasRecentVote(id, device_hash, vote_type, 12 * 3600 * 1000);
        if (!alreadyVoted) {
          await insertVerification({
            id: newId('v'),
            dump_id: id,
            device_hash,
            vote_type,
            created_at: new Date().toISOString(),
          });
          const before = updatedDump.status;
          if (trusted) {
            updatedDump = await applyVoteToDump(updatedDump, id, vote_type);
            message = vote_type === 'cleaned'
              ? 'Cleanup photo submitted. Status set to pending verification.'
              : 'Confirmed dump still exists. Priority increased.';
          } else {
            message = 'Thanks, your check is recorded. It starts counting towards the site status once your identity is a day old.';
          }
          await logEvent('check_recorded', id, device_hash, { vote_type, counted: trusted });
          if (updatedDump.status !== before) {
            await logEvent('status_changed', id, device_hash, { from: before, to: updatedDump.status });
          }
        } else {
          message = 'Photo added. You already voted on status in the last 12 hours.';
        }
      }

      res.json({ message, dump: updatedDump, distance_m: Math.round(distance) });
    } catch (err) {
      handleDbError(res, err, 'Failed to document dump');
    }
  },
);

// Unified Stats Endpoint
app.get('/api/stats', async (_req, res) => {
  try {
    const [dumps, reports] = await Promise.all([getAllDumps(), getAllReports()]);
    const constituencyStats = getConstituencyStats(dumps);
    const wardStats = getWardStats(dumps);
    const zoneStats = getZoneStats(dumps);

    res.json({
      constituencyStats,
      wardStats,
      zoneStats,
      overview: (() => {
        const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
        const resolvedDumps = dumps.filter((d) => d.status === 'resolved' && d.resolved_at);
        const cleanedThisWeek = resolvedDumps.filter(
          (d) => new Date(d.resolved_at!).getTime() >= weekAgo,
        ).length;
        const avgCleanupDays = resolvedDumps.length > 0
          ? resolvedDumps.reduce((sum, d) => {
              const days =
                (new Date(d.resolved_at!).getTime() - new Date(d.created_at).getTime()) /
                (1000 * 60 * 60 * 24);
              return sum + Math.max(0, days);
            }, 0) / resolvedDumps.length
          : 0;

        return {
          total_reported: dumps.length,
          citizen_reports: reports.length,
          active: dumps.filter((d) => d.status === 'active').length,
          pending: dumps.filter((d) => d.status === 'pending_verification').length,
          resolved: dumps.filter((d) => d.status === 'resolved').length,
          cleaned_this_week: cleanedThisWeek,
          avg_cleanup_days: Math.round(avgCleanupDays * 10) / 10,
        };
      })(),
    });
  } catch (err) {
    handleDbError(res, err, 'Failed to load stats');
  }
});

// ── Admin API ──────────────────────────────────────────────────────────────

app.post('/api/admin/login', (req, res) => {
  if (!adminEnabled()) {
    return res.status(503).json({ error: 'Admin access is not configured.' });
  }
  if (!adminLoginLimiter(req.ip ?? 'unknown')) {
    return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  }
  const { password } = req.body ?? {};
  if (typeof password !== 'string' || !safeEqual(password, ADMIN_PASSWORD)) {
    return res.status(401).json({ error: 'Invalid admin password' });
  }
  res.json({ token: makeAdminToken() });
});

app.get('/api/admin/data', requireAdmin, async (_req, res) => {
  try {
    const state = await getFullState();
    res.json(state);
  } catch (err) {
    handleDbError(res, err, 'Failed to load admin data');
  }
});

app.put('/api/admin/dumps/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const { status, confidence_score, address_text } = req.body ?? {};

    const dump = await getDumpById(id);
    if (!dump) {
      return res.status(404).json({ error: 'Garbage dump not found' });
    }

    const updates: Partial<Dump> = {};
    if (status !== undefined && status !== null && status !== '') {
      const parsed = parseDumpStatus(status);
      updates.status = parsed;
      updates.resolved_at = parsed === 'resolved'
        ? dump.resolved_at || new Date().toISOString()
        : null;
    }
    if (confidence_score !== undefined) {
      if (typeof confidence_score !== 'number' || !Number.isFinite(confidence_score)) {
        throw new ValidationError('confidence_score must be a number');
      }
      updates.confidence_score = Math.max(0, Math.min(100, Math.round(confidence_score)));
    }
    if (address_text !== undefined) {
      updates.address_text = parseText(address_text, MAX_ADDRESS_CHARS, 'address_text');
    }

    const updatedDump = await updateDump(id, updates);
    res.json({ message: 'Dump updated successfully', dump: updatedDump });
  } catch (err) {
    handleDbError(res, err, 'Failed to update dump');
  }
});

app.delete('/api/admin/dumps/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const dump = await getDumpById(id);
    if (!dump) {
      return res.status(404).json({ error: 'Dump not found' });
    }

    await deleteDump(id);
    res.json({ message: 'Dump and associated reports deleted' });
  } catch (err) {
    handleDbError(res, err, 'Failed to delete dump');
  }
});

app.delete('/api/admin/reports/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const report = await deleteReport(id);
    if (!report) {
      return res.status(404).json({ error: 'Report not found' });
    }

    const dump = await getDumpById(report.dump_id);
    if (dump) {
      const photos = dump.photos.filter((p) => p !== report.image_url);
      await updateDump(dump.id, { photos });
    }

    res.json({ message: 'Citizen report photo deleted' });
  } catch (err) {
    handleDbError(res, err, 'Failed to delete report');
  }
});

app.delete('/api/admin/verifications/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseId(req.params.id);
    await deleteVerification(id);
    res.json({ message: 'Verification log deleted' });
  } catch (err) {
    handleDbError(res, err, 'Failed to delete verification');
  }
});

// Unknown API routes get JSON, not the SPA shell.
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Malformed JSON, oversized bodies and other middleware errors.
app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  const status = (err as { status?: number })?.status;
  if (status === 413) return res.status(413).json({ error: 'Request too large.' });
  if (status === 400) return res.status(400).json({ error: 'Malformed request.' });
  handleDbError(res, err, 'Something went wrong. Please try again.');
});

function getConstituencyStats(dumps: Dump[]) {
  const map: Record<number, { active: number; resolved: number; pending: number }> = {};

  dumps.forEach((d) => {
    if (!map[d.constituency_id]) {
      map[d.constituency_id] = { active: 0, resolved: 0, pending: 0 };
    }
    if (d.status === 'active') map[d.constituency_id].active++;
    else if (d.status === 'pending_verification') map[d.constituency_id].pending++;
    else if (d.status === 'resolved') map[d.constituency_id].resolved++;
  });

  return constituencies.map((c: any) => {
    const item = map[c.id] || { active: 0, resolved: 0, pending: 0 };
    const total = item.active + item.resolved + item.pending;
    return {
      id: c.id,
      name: c.name,
      subLabel: `${c.mla_name} (${c.party})`,
      active_dumps: item.active + item.pending,
      resolved_dumps: item.resolved,
      percentage_cleaned: total > 0 ? Math.round((item.resolved / total) * 100) : 100,
    };
  }).sort((a: any, b: any) => b.active_dumps - a.active_dumps);
}

function getWardStats(dumps: Dump[]) {
  const map: Record<number, { active: number; resolved: number; pending: number }> = {};

  dumps.forEach((d) => {
    if (!map[d.ward_id]) {
      map[d.ward_id] = { active: 0, resolved: 0, pending: 0 };
    }
    if (d.status === 'active') map[d.ward_id].active++;
    else if (d.status === 'pending_verification') map[d.ward_id].pending++;
    else if (d.status === 'resolved') map[d.ward_id].resolved++;
  });

  return wards.map((w: any) => {
    const item = map[w.id] || { active: 0, resolved: 0, pending: 0 };
    const total = item.active + item.resolved + item.pending;
    return {
      id: w.id,
      name: `Ward ${w.ward_number}: ${w.name}`,
      subLabel: w.zone,
      active_dumps: item.active + item.pending,
      resolved_dumps: item.resolved,
      percentage_cleaned: total > 0 ? Math.round((item.resolved / total) * 100) : 100,
    };
  })
    .filter((w: any) => w.active_dumps + w.resolved_dumps > 0)
    .sort((a: any, b: any) => b.active_dumps - a.active_dumps);
}

function getZoneStats(dumps: Dump[]) {
  const zoneMap: Record<string, { active: number; resolved: number; pending: number }> = {};
  const zones = Array.from(new Set(wards.map((w: any) => w.zone))) as string[];

  zones.forEach((z) => {
    zoneMap[z] = { active: 0, resolved: 0, pending: 0 };
  });

  dumps.forEach((d) => {
    const ward = wards.find((w: any) => w.id === d.ward_id);
    if (ward) {
      const z = ward.zone;
      if (d.status === 'active') zoneMap[z].active++;
      else if (d.status === 'pending_verification') zoneMap[z].pending++;
      else if (d.status === 'resolved') zoneMap[z].resolved++;
    }
  });

  return zones.map((z, idx) => {
    const item = zoneMap[z];
    const total = item.active + item.resolved + item.pending;
    return {
      id: idx + 1,
      name: z,
      subLabel: 'Greater Hyderabad Municipal Corp.',
      active_dumps: item.active + item.pending,
      resolved_dumps: item.resolved,
      percentage_cleaned: total > 0 ? Math.round((item.resolved / total) * 100) : 100,
    };
  }).sort((a: any, b: any) => b.active_dumps - a.active_dumps);
}

setupProductionStatic();

export default app;

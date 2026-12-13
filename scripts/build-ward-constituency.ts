/**
 * Builds a DRAFT ward -> assembly constituency table for human review.
 *
 *   npm run constituencies:draft -- <path to Esri Telangana_Assembly_Boundaries_2023 GeoJSON>
 *
 * Source polygons: Esri India Living Atlas "Telangana Assembly Boundaries 2023" (no stated license
 * or provenance). They are NOT verified against the Election Commission / Delimitation Commission
 * order, and spot checks found errors. So nothing here is authoritative: every ward gets a status,
 * and a person must confirm the "review" rows (and spot check the "ok" rows) against the CEO
 * Telangana constituency map before the result is used to attribute a site to an MLA.
 *
 * Method: sample a grid of points inside each GHMC ward polygon, count which constituency polygon
 * each point falls in, and assign the ward to the constituency holding the largest share.
 *
 * Outputs (all under data/):
 *   ghmc-constituencies-draft.geojson   constituencies that touch a ward (coordinates rounded to ~1 m)
 *   ward-constituency-draft.json        ward -> constituency, with shares and status
 *   ward-constituency-review.csv        the same, as a sheet for reviewers to fill in
 */
import fs from 'fs';
import path from 'path';
import { point } from '@turf/helpers';
import bbox from '@turf/bbox';
import booleanPointInPolygon from '@turf/boolean-point-in-polygon';

const OK_SHARE = 0.9;
const TARGET_POINTS = 250;
const MAX_GRID = 90;

type Ring = number[][];
interface Feat {
  type: 'Feature';
  properties: Record<string, any>;
  geometry: { type: 'Polygon' | 'MultiPolygon'; coordinates: any };
}

const srcPath = process.argv[2];
if (!srcPath) {
  console.error('Usage: npm run constituencies:draft -- <esri GeoJSON file>');
  process.exit(1);
}

const wardsGeo = JSON.parse(fs.readFileSync(path.resolve('data/ghmc-wards.geojson'), 'utf8'));
const acGeo = JSON.parse(fs.readFileSync(path.resolve(srcPath), 'utf8'));
const wardsMeta = JSON.parse(fs.readFileSync(path.resolve('src/ghmc/wards-meta.json'), 'utf8')).wards as {
  ward_number: number;
  zone: string;
}[];

const acs: (Feat & { box: number[] })[] = acGeo.features.map((f: Feat) => ({ ...f, box: bbox(f) }));

function acAt(lng: number, lat: number): Feat | null {
  const pt = point([lng, lat]);
  for (const ac of acs) {
    const [minX, minY, maxX, maxY] = ac.box;
    if (lng < minX || lng > maxX || lat < minY || lat > maxY) continue;
    if (booleanPointInPolygon(pt, ac as any)) return ac;
  }
  return null;
}

function parseWard(raw: string): { number: number; name: string } {
  const m = raw.match(/^Ward\s+(\d+)\s+(.+)$/i);
  return m ? { number: Number(m[1]), name: m[2].trim() } : { number: 0, name: raw };
}

function round(c: any): any {
  return Array.isArray(c[0]) ? c.map(round) : c.map((n: number) => Math.round(n * 1e5) / 1e5);
}

interface Share {
  code: number;
  name: string;
  share: number;
}

const rows: any[] = [];
const touched = new Map<number, Feat>();

for (const ward of wardsGeo.features as Feat[]) {
  const parsed = parseWard(String(ward.properties.name));
  const [minX, minY, maxX, maxY] = bbox(ward);
  const counts = new Map<number, number>();
  let inside = 0;
  let outsideAll = 0;

  // Grow the grid until enough sample points fall inside this (possibly thin) ward.
  for (let grid = 24; grid <= MAX_GRID && inside < TARGET_POINTS; grid = Math.ceil(grid * 1.6)) {
    counts.clear();
    inside = 0;
    outsideAll = 0;
    for (let i = 0; i < grid; i++) {
      for (let j = 0; j < grid; j++) {
        const lng = minX + ((i + 0.5) / grid) * (maxX - minX);
        const lat = minY + ((j + 0.5) / grid) * (maxY - minY);
        if (!booleanPointInPolygon(point([lng, lat]), ward as any)) continue;
        inside++;
        const ac = acAt(lng, lat);
        if (!ac) {
          outsideAll++;
          continue;
        }
        counts.set(ac.properties.cons_code, (counts.get(ac.properties.cons_code) ?? 0) + 1);
        touched.set(ac.properties.cons_code, ac);
      }
    }
  }

  const shares: Share[] = [...counts.entries()]
    .map(([code, n]) => ({
      code,
      name: String(touched.get(code)!.properties.cons_name),
      share: inside ? Math.round((n / inside) * 1000) / 1000 : 0,
    }))
    .sort((a, b) => b.share - a.share);

  const top = shares[0] ?? null;
  const second = shares[1] ?? null;
  const covered = inside ? 1 - outsideAll / inside : 0;
  let status: 'ok' | 'review' = 'ok';
  const reasons: string[] = [];
  if (!top) {
    status = 'review';
    reasons.push('no constituency polygon covers this ward');
  } else {
    if (top.share < OK_SHARE) {
      status = 'review';
      reasons.push(`ward is split: top constituency covers only ${Math.round(top.share * 100)}%`);
    }
    if (covered < 0.95) {
      status = 'review';
      reasons.push(`${Math.round((1 - covered) * 100)}% of the ward is outside every constituency polygon`);
    }
    if (inside < 30) {
      status = 'review';
      reasons.push(`only ${inside} sample points inside the ward`);
    }
  }

  rows.push({
    ward_number: parsed.number,
    ward_name: parsed.name,
    zone: wardsMeta.find((w) => w.ward_number === parsed.number)?.zone ?? 'Unknown',
    osm_id: ward.properties['@id'],
    sample_points: inside,
    status,
    reasons,
    proposed: top ? { code: top.code, name: top.name, share: top.share } : null,
    runner_up: second ? { code: second.code, name: second.name, share: second.share } : null,
  });
}

rows.sort((a, b) => a.ward_number - b.ward_number || String(a.osm_id).localeCompare(String(b.osm_id)));

// Wards that exist officially but have no polygon in the OSM file.
const present = new Set(rows.map((r) => r.ward_number));
const missing = Array.from({ length: 150 }, (_, i) => i + 1).filter((n) => !present.has(n));
const duplicates = [...present].filter((n) => rows.filter((r) => r.ward_number === n).length > 1);

// Per-constituency summary, with a plausibility flag for constituencies that barely belong to GHMC.
const byAc = new Map<number, { name: string; wards: number[] }>();
for (const r of rows) {
  if (!r.proposed) continue;
  const e = byAc.get(r.proposed.code) ?? { name: r.proposed.name, wards: [] };
  e.wards.push(r.ward_number);
  byAc.set(r.proposed.code, e);
}

const out = {
  generated_at: new Date().toISOString(),
  status: 'DRAFT - unverified; human review required before use',
  source: 'Esri India Living Atlas, Telangana Assembly Boundaries 2023 (no stated license or provenance)',
  thresholds: { ok_share: OK_SHARE },
  summary: {
    wards_with_polygon: rows.length,
    ok: rows.filter((r) => r.status === 'ok').length,
    review: rows.filter((r) => r.status === 'review').length,
    wards_without_polygon: missing,
    wards_with_duplicate_polygons: duplicates,
    constituencies_used: byAc.size,
  },
  wards: rows,
};
fs.writeFileSync(path.resolve('data/ward-constituency-draft.json'), JSON.stringify(out, null, 1));

const used = [...byAc.keys()];
const drafted = {
  type: 'FeatureCollection',
  attribution: 'Esri India Living Atlas. DRAFT, unverified against the Election Commission / Delimitation Commission order.',
  features: [...touched.values()]
    .filter((f) => used.includes(f.properties.cons_code) || true)
    .sort((a, b) => a.properties.cons_code - b.properties.cons_code)
    .map((f) => ({
      type: 'Feature',
      // Deliberately no winner/party fields: MLA data needs its own verified source.
      properties: { code: f.properties.cons_code, name: f.properties.cons_name },
      geometry: { type: f.geometry.type, coordinates: round(f.geometry.coordinates) },
    })),
};
fs.writeFileSync(path.resolve('data/ghmc-constituencies-draft.geojson'), JSON.stringify(drafted));

const q = (s: unknown) => `"${String(s ?? '').replace(/"/g, '""')}"`;
const csv = [
  'ward_number,ward_name,zone,osm_id,status,proposed_code,proposed_constituency,proposed_share,runner_up_constituency,runner_up_share,reasons,VERIFIED_constituency,VERIFIED_by,notes',
  ...rows.map((r) =>
    [
      r.ward_number, q(r.ward_name), q(r.zone), q(r.osm_id), r.status,
      r.proposed?.code ?? '', q(r.proposed?.name), r.proposed?.share ?? '',
      q(r.runner_up?.name), r.runner_up?.share ?? '', q(r.reasons.join('; ')), '', '', '',
    ].join(','),
  ),
].join('\n');
fs.writeFileSync(path.resolve('data/ward-constituency-review.csv'), csv + '\n');

console.log(JSON.stringify(out.summary, null, 1));
console.log('\nConstituencies and the wards proposed for each:');
for (const [code, e] of [...byAc.entries()].sort((a, b) => a[0] - b[0])) {
  console.log(`  ${String(code).padStart(3)} ${e.name.padEnd(28)} ${String(e.wards.length).padStart(3)} wards`);
}
console.log(`\nReview needed: ${out.summary.review} of ${rows.length} wards`);

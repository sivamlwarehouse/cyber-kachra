import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const draft = JSON.parse(fs.readFileSync('data/ward-constituency-draft.json', 'utf8'));
const geo = JSON.parse(fs.readFileSync('data/ghmc-constituencies-draft.geojson', 'utf8'));
const csv = fs.readFileSync('data/ward-constituency-review.csv', 'utf8').trim().split('\n');

test('the ward-constituency table is clearly labelled as an unverified draft', () => {
  assert.match(draft.status, /DRAFT/);
  assert.match(draft.status, /unverified/);
});

test('every ward polygon has a row, and the known gaps are reported honestly', () => {
  assert.equal(draft.wards.length, 145);
  assert.deepEqual(draft.summary.wards_without_polygon, [3, 4, 11, 13, 31, 113]);
  assert.deepEqual(draft.summary.wards_with_duplicate_polygons, [37]);
  assert.equal(draft.summary.ok + draft.summary.review, draft.wards.length);
});

test('"ok" requires a dominant constituency; everything else is marked for review with a reason', () => {
  for (const w of draft.wards) {
    if (w.status === 'ok') {
      assert.ok(w.proposed && w.proposed.share >= draft.thresholds.ok_share, `ward ${w.ward_number}`);
      assert.deepEqual(w.reasons, []);
    } else {
      assert.equal(w.status, 'review');
      assert.ok(w.reasons.length > 0, `ward ${w.ward_number} needs a reason`);
    }
  }
});

test('every proposed constituency has a polygon, and no MLA or party data is copied in', () => {
  const codes = new Set(geo.features.map((f: any) => f.properties.code));
  for (const w of draft.wards) if (w.proposed) assert.ok(codes.has(w.proposed.code), w.proposed.name);
  for (const f of geo.features) {
    assert.deepEqual(Object.keys(f.properties).sort(), ['code', 'name']);
  }
});

test('the review sheet has one row per ward and blank columns for reviewers', () => {
  assert.equal(csv.length, 1 + draft.wards.length);
  assert.match(csv[0], /VERIFIED_constituency,VERIFIED_by,notes$/);
  assert.ok(csv.slice(1).every((line) => line.endsWith(',,,')), 'verified columns must start empty');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ValidationError,
  createRateLimiter,
  decodeImageDataUrl,
  parseLocationSource,
  parseCoordinate,
  parseDeviceHash,
  parseDumpStatus,
  parseImageDataUrl,
  parseSeverity,
  parseText,
  parseVoteType,
} from '../src/validation';

const tinyJpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

test('image: accepts small jpeg/png/webp data URLs', () => {
  assert.equal(parseImageDataUrl(tinyJpeg), tinyJpeg);
  assert.doesNotThrow(() => parseImageDataUrl('data:image/png;base64,iVBORw0KGgo='));
  assert.doesNotThrow(() => parseImageDataUrl('data:image/webp;base64,UklGRg=='));
});

test('image: rejects external URLs, svg, non-strings and oversized photos', () => {
  assert.throws(() => parseImageDataUrl('https://example.com/track.gif'), ValidationError);
  assert.throws(() => parseImageDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), ValidationError);
  assert.throws(() => parseImageDataUrl(42), ValidationError);
  const big = 'data:image/jpeg;base64,' + 'A'.repeat(600 * 1024);
  assert.throws(() => parseImageDataUrl(big), /too large/);
});

test('coordinates: reject NaN, strings that are not numbers and out-of-range values', () => {
  assert.equal(parseCoordinate(17.4, 'lat'), 17.4);
  assert.equal(parseCoordinate('78.5', 'lng'), 78.5);
  assert.throws(() => parseCoordinate('abc', 'lat'), ValidationError);
  assert.throws(() => parseCoordinate(null, 'lat'), ValidationError);
  assert.throws(() => parseCoordinate(91, 'lat'), ValidationError);
  assert.throws(() => parseCoordinate(181, 'lng'), ValidationError);
});

test('device hash: only safe 8-64 char ids', () => {
  assert.equal(parseDeviceHash('citizen-abc12345'), 'citizen-abc12345');
  assert.throws(() => parseDeviceHash('short'), ValidationError);
  assert.throws(() => parseDeviceHash("x'; drop table dumps;--"), ValidationError);
  assert.throws(() => parseDeviceHash(undefined), ValidationError);
});

test('enums: severity defaults, unknown values rejected', () => {
  assert.equal(parseSeverity(undefined), 'moderate');
  assert.equal(parseSeverity('critical'), 'critical');
  assert.throws(() => parseSeverity('apocalyptic'), ValidationError);
  assert.equal(parseDumpStatus('resolved'), 'resolved');
  assert.throws(() => parseDumpStatus('deleted'), ValidationError);
  assert.equal(parseVoteType(null), null);
  assert.equal(parseVoteType('cleaned'), 'cleaned');
  assert.throws(() => parseVoteType('upvote'), ValidationError);
});

test('text: trims, caps length, rejects non-strings', () => {
  assert.equal(parseText('  hello  ', 10, 'note'), 'hello');
  assert.equal(parseText(undefined, 10, 'note'), '');
  assert.throws(() => parseText('x'.repeat(11), 10, 'note'), /too long/);
  assert.throws(() => parseText({}, 10, 'note'), ValidationError);
});

test('rate limiter: blocks after the limit and resets after the window', () => {
  const allow = createRateLimiter(3, 1000);
  assert.ok(allow('ip', 0));
  assert.ok(allow('ip', 10));
  assert.ok(allow('ip', 20));
  assert.equal(allow('ip', 30), false);
  assert.ok(allow('other', 30));
  assert.ok(allow('ip', 1001));
});

test('decodeImageDataUrl returns the mime type and the exact bytes', () => {
  const { mime, buffer } = decodeImageDataUrl(tinyJpeg);
  assert.equal(mime, 'image/jpeg');
  assert.deepEqual([...buffer.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.throws(() => decodeImageDataUrl('data:text/html;base64,PGI+'), ValidationError);
});

test('location source: only an explicit "device" counts as GPS', () => {
  assert.equal(parseLocationSource('device'), 'device');
  assert.equal(parseLocationSource('manual'), 'manual');
  assert.equal(parseLocationSource(undefined), 'manual');
  assert.equal(parseLocationSource('gps; drop table'), 'manual');
});

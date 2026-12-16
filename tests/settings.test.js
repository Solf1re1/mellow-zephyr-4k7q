const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULTS, sanitize } = require('../src/main/settings');

test('settings defaults include cloud controls and low power', () => {
  assert.equal(DEFAULTS.cloudAmount, 1);
  assert.equal(DEFAULTS.cloudSpeed, 1);
  assert.equal(DEFAULTS.cloudsBehindIcons, true);
  assert.equal(DEFAULTS.lowPower, false);
});

test('sanitize clamps ranges and drops bad values', () => {
  const clean = sanitize({
    intensity: 5,
    wind: -9,
    size: 0.1,
    cloudAmount: 99,
    cloudSpeed: 0,
    fps: 45,
    weather: 'hail',
    paused: 'yes',
    unknown: 1,
  });
  assert.deepEqual(clean, {
    intensity: 1,
    wind: -1,
    size: 0.5,
    cloudAmount: 2,
    cloudSpeed: 0.25,
  });
});

test('sanitize keeps valid values and locations', () => {
  const loc = { name: 'Paris', region: '', country: 'France', latitude: 48.85, longitude: 2.35 };
  const clean = sanitize({
    mode: 'live',
    weather: 'rain',
    cloudAmount: 1.5,
    cloudSpeed: 2,
    location: loc,
    units: 'fahrenheit',
    lowPower: true,
    fps: 30,
  });
  assert.equal(clean.mode, 'live');
  assert.equal(clean.weather, 'rain');
  assert.equal(clean.cloudAmount, 1.5);
  assert.equal(clean.cloudSpeed, 2);
  assert.equal(clean.units, 'fahrenheit');
  assert.equal(clean.fps, 30);
  assert.equal(clean.lowPower, true);
  assert.deepEqual(clean.location, loc);
});

test('sanitize rejects bad locations', () => {
  assert.deepEqual(sanitize({ location: { latitude: 999, longitude: 0 } }), {});
  assert.deepEqual(sanitize({ location: 'Paris' }), {});
  assert.deepEqual(sanitize({ location: null }), { location: null });
});

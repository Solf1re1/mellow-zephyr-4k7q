const test = require('node:test');
const assert = require('node:assert/strict');
const { appName } = require('../src/main/media-win');

test('appName turns Windows app ids into readable names', () => {
  assert.equal(appName('SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify'), 'Spotify');
  assert.equal(appName('MSEdge'), 'Edge');
  assert.equal(appName('brave.exe'), 'Brave');
  assert.equal(appName('Chrome'), 'Chrome');
  assert.equal(appName('Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic'), 'Music');
});

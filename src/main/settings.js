// Persists Panefall's settings in <userData>/settings.json and validates every change, so a
// bad value from disk or from the Control Center can never reach the rest of the app.
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const WEATHERS = ['snow', 'rain', 'storm', 'leaves', 'blossoms', 'clear'];

const DEFAULTS = Object.freeze({
  paused: false,
  mode: 'manual', // 'manual' = the weather you pick, 'live' = the real weather at `location`
  weather: 'snow',
  intensity: 0.35, // 0..1
  wind: 0.15, // -1 (blowing left) .. 1 (blowing right)
  size: 1, // 0.5..1.8
  depth: 0.5, // 0..1, how much collects on windows
  speed: 1, // 0.3..2.5, fall speed multiplier
  opacity: 1, // 0.15..1, overall transparency
  collectOnWindows: true,
  rainOnGlass: false, // raindrops bead up on app windows and trickle down
  collectOnDock: true, // needs the Accessibility permission on macOS
  behindWindows: false,
  behindTaskbar: true,
  clouds: false, // soft drifting clouds across the top of the screen
  cloudAmount: 1, // 0.25..2, how many clouds drift across the sky (live weather: 1 = real cloud cover)
  cloudSpeed: 1, // 0.25..2.5, how fast the clouds drift (live weather: 1 = real wind)
  cloudsBehindIcons: true, // Windows: draw clouds behind desktop icons and open windows
  sunMoon: true, // glowing sun by day and crescent/full moon + stars by night
  plow: true,
  lightning: true,
  umbrella: true, // weather parts around the mouse pointer
  mouseWind: false, // moving the mouse swirls nearby weather
  santa: false, // classic Santa sleigh & reindeer flying across the sky
  icicles: false, // translucent icicles under snow-covered window ledges
  ornaments: false, // mix twinkling stars and festive ornaments into snow
  frost: false, // soft icy frost vignette around screen edges
  rainbow: false, // iridescent pastel colors on snowflakes
  keepGroundSnow: true, // ground snow lingers much longer after snow stops
  overFullscreen: false,
  lowPower: false, // 30 fps and fewer flakes
  fps: 60, // 30 or 60
  pauseOnBattery: false,
  pauseOnMouse: false, // pause while moving the mouse
  pauseOnKey: false, // pause while typing on the keyboard
  dryWeather: 'seasonal', // live mode when it is dry outside: 'seasonal' (leaves, blossoms) or 'clear'
  location: null, // { name, region, country, latitude, longitude }
  units: 'celsius', // or 'fahrenheit'
  menuBarTemperature: true,
  precipitationAlerts: true,
  shortcuts: true,
  showInDock: true,
  // Ambient sound (generated live; off until the user turns it on)
  soundOn: false,
  soundMaster: 0.6,
  soundRain: 0.7,
  soundWind: 0.5,
  soundFire: 0,
  soundThunder: 0.8,
  soundMatch: true, // rain only while it rains, wind follows the gusts
  nowPlaying: true, // show the song that's playing in the Quick Panel
  mediaKeys: false, // control browser music (Brave, Chrome, Safari…) with the media keys; needs Accessibility
  quickPanel: true, // clicking the menu-bar icon opens the Quick Panel (off: it shows the menu)
});

const bool = (v) => (typeof v === 'boolean' ? v : undefined);
const oneOf = (...allowed) => (v) => (allowed.includes(v) ? v : undefined);
const range = (min, max) => (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined);
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

function location(v) {
  if (v === null) return null;
  if (!v || typeof v !== 'object') return undefined;
  const latitude = Number(v.latitude);
  const longitude = Number(v.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    return undefined;
  }
  return { name: text(v.name, 80), region: text(v.region, 80), country: text(v.country, 80), latitude, longitude };
}

const SCHEMA = {
  paused: bool,
  mode: oneOf('manual', 'live'),
  weather: oneOf(...WEATHERS),
  intensity: range(0, 1),
  wind: range(-1, 1),
  size: range(0.5, 1.8),
  depth: range(0, 1),
  speed: range(0.3, 2.5),
  opacity: range(0.15, 1),
  collectOnWindows: bool,
  rainOnGlass: bool,
  collectOnDock: bool,
  behindWindows: bool,
  behindTaskbar: bool,
  clouds: bool,
  cloudAmount: range(0.25, 2),
  cloudSpeed: range(0.25, 2.5),
  cloudsBehindIcons: bool,
  sunMoon: bool,
  plow: bool,
  lightning: bool,
  umbrella: bool,
  mouseWind: bool,
  santa: bool,
  icicles: bool,
  ornaments: bool,
  frost: bool,
  rainbow: bool,
  keepGroundSnow: bool,
  overFullscreen: bool,
  lowPower: bool,
  fps: oneOf(30, 60),
  pauseOnBattery: bool,
  pauseOnMouse: bool,
  pauseOnKey: bool,
  dryWeather: oneOf('seasonal', 'clear'),
  location,
  units: oneOf('celsius', 'fahrenheit'),
  menuBarTemperature: bool,
  precipitationAlerts: bool,
  shortcuts: bool,
  showInDock: bool,
  soundOn: bool,
  soundMaster: range(0, 1),
  soundRain: range(0, 1),
  soundWind: range(0, 1),
  soundFire: range(0, 1),
  soundThunder: range(0, 1),
  soundMatch: bool,
  nowPlaying: bool,
  mediaKeys: bool,
  quickPanel: bool,
};

/** Keeps only known keys with valid values (numbers are clamped into range). */
function sanitize(patch) {
  const clean = {};
  if (!patch || typeof patch !== 'object') return clean;
  for (const [key, check] of Object.entries(SCHEMA)) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    const value = check(patch[key]);
    if (value !== undefined) clean[key] = value;
  }
  return clean;
}

const file = () => path.join(app.getPath('userData'), 'settings.json');

function load() {
  try {
    return { ...DEFAULTS, ...sanitize(JSON.parse(fs.readFileSync(file(), 'utf8'))) };
  } catch {
    return { ...DEFAULTS };
  }
}

function save(settings) {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify(settings, null, 2));
  } catch (err) {
    console.error('[panefall] could not save settings:', err.message);
  }
}

module.exports = { DEFAULTS, WEATHERS, sanitize, load, save };

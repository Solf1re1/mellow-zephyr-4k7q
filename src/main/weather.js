// Live weather from Open-Meteo (https://open-meteo.com): free for non-commercial use, no API
// key, no account. Turns the conditions at a place into a Panefall scene: which weather,
// how heavy, and which way the wind pushes it across the screen.
//
// Cloud cover for places in the United States comes from the National Weather Service
// (https://api.weather.gov), which follows local conditions better than Open-Meteo's global
// model. Open-Meteo's cloud cover is the fallback.
//
// The only data that leaves the computer is the latitude/longitude of the place the user
// picked (and the text they type into the place search).
const { EventEmitter } = require('events');

const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search';
const NWS_POINTS_URL = 'https://api.weather.gov/points';
const NWS_HEADERS = { Accept: 'application/geo+json', 'User-Agent': 'Panefall/0.1 (desktop weather overlay)' };
const REFRESH_MS = 5 * 60 * 1000;

// WMO weather interpretation codes -> [description, scene, intensity 0..1]
const CODES = {
  0: ['Clear', 'clear', 0],
  1: ['Mostly clear', 'clear', 0],
  2: ['Partly cloudy', 'clear', 0],
  3: ['Overcast', 'clear', 0],
  45: ['Fog', 'clear', 0],
  48: ['Freezing fog', 'clear', 0],
  51: ['Light drizzle', 'rain', 0.12],
  53: ['Drizzle', 'rain', 0.22],
  55: ['Heavy drizzle', 'rain', 0.32],
  56: ['Freezing drizzle', 'rain', 0.2],
  57: ['Freezing drizzle', 'rain', 0.3],
  61: ['Light rain', 'rain', 0.3],
  63: ['Rain', 'rain', 0.55],
  65: ['Heavy rain', 'rain', 0.9],
  66: ['Freezing rain', 'rain', 0.45],
  67: ['Freezing rain', 'rain', 0.75],
  71: ['Light snow', 'snow', 0.25],
  73: ['Snow', 'snow', 0.5],
  75: ['Heavy snow', 'snow', 0.85],
  77: ['Snow grains', 'snow', 0.2],
  80: ['Rain showers', 'rain', 0.4],
  81: ['Rain showers', 'rain', 0.65],
  82: ['Violent rain showers', 'rain', 0.95],
  85: ['Snow showers', 'snow', 0.45],
  86: ['Heavy snow showers', 'snow', 0.8],
  95: ['Thunderstorm', 'storm', 0.7],
  96: ['Thunderstorm with hail', 'storm', 0.85],
  99: ['Thunderstorm with hail', 'storm', 0.95],
};

function describe(code) {
  const [description, weather, intensity] = CODES[code] || ['Unknown', 'clear', 0];
  return { description, weather, intensity };
}

/** What to show when it is dry outside: blossoms in spring, leaves in autumn (hemisphere-aware). */
function seasonalWeather(date, latitude) {
  let month = date.getMonth(); // 0 = January
  if (latitude < 0) month = (month + 6) % 12;
  if (month >= 2 && month <= 4) return 'blossoms';
  if (month >= 8 && month <= 10) return 'leaves';
  return 'clear';
}

/** Wind as a sideways push on screen: -1 (to the left) .. 1 (to the right). */
function screenWind(speedKmh, fromDegrees) {
  const toward = ((fromDegrees + 180) * Math.PI) / 180; // meteorological direction is where it comes FROM
  return Math.max(-1, Math.min(1, (Math.sin(toward) * speedKmh) / 40));
}

// Real cloud drift on screen, as a signed fraction of the screen width per second (right is +).
// The weather feed gives wind near the ground; at cloud height it is about 1.4x stronger. The
// clouds sit about 2 km from the viewer and a desktop screen shows about 60 degrees of sky.
const CLOUD_WIND_FACTOR = 1.4;
const CLOUD_DISTANCE_M = 2000;
const SCREEN_FOV = Math.PI / 3;
function cloudDrift(speedKmh, fromDegrees) {
  const toward = ((fromDegrees + 180) * Math.PI) / 180;
  const atCloud = (Math.max(0, Number(speedKmh) || 0) / 3.6) * CLOUD_WIND_FACTOR;
  return (Math.sin(toward) * atCloud) / CLOUD_DISTANCE_M / SCREEN_FOV;
}

// Cloud cover as a fraction of the sky (0 = clear, 1 = overcast), from the feed's percent.
// If the feed leaves it out, fall back to a rough value for the weather code.
const CODE_COVER = {
  0: 0, 1: 0.15, 2: 0.45, 3: 0.95, 45: 0.9, 48: 0.9,
  51: 0.7, 53: 0.8, 55: 0.9, 56: 0.75, 57: 0.85,
  61: 0.8, 63: 0.9, 65: 1, 66: 0.9, 67: 1,
  71: 0.8, 73: 0.9, 75: 1, 77: 0.85,
  80: 0.75, 81: 0.85, 82: 1, 85: 0.8, 86: 0.9,
  95: 0.95, 96: 1, 99: 1,
};
function cloudCover(code, percent) {
  const p = percent === null || percent === undefined || percent === '' ? NaN : Number(percent);
  if (Number.isFinite(p)) return Math.max(0, Math.min(1, p / 100));
  return CODE_COVER[code] ?? 0.5;
}

// Simple words for a dry sky, from how much of it the clouds cover.
function skyWords(cover) {
  if (cover < 0.15) return 'Clear';
  if (cover < 0.45) return 'Partly cloudy';
  if (cover < 0.8) return 'Mostly cloudy';
  return 'Overcast';
}

// How long an ISO 8601 duration lasts, e.g. PT1H, PT3H, P1DT12H.
function durationMs(text) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(text || ''));
  if (!m) return NaN;
  return ((((+m[1] || 0) * 24 + (+m[2] || 0)) * 60 + (+m[3] || 0)) * 60 + (+m[4] || 0)) * 1000;
}

// The sky cover (percent) that the NWS grid has for right now, or null.
function nwsSkyCoverAt(grid, nowMs = Date.now()) {
  const values = grid && grid.properties && grid.properties.skyCover && grid.properties.skyCover.values;
  if (!Array.isArray(values)) return null;
  for (const v of values) {
    const [startText, endText] = String(v.validTime || '').split('/');
    const start = Date.parse(startText);
    const value = Number(v.value);
    if (!Number.isFinite(start) || !Number.isFinite(value)) continue;
    const end = /^P/i.test(endText || '') ? start + durationMs(endText) : Date.parse(endText);
    if (!Number.isFinite(end)) continue;
    if (nowMs >= start && nowMs < end) return value;
  }
  return null;
}

const nwsGridCache = new Map(); // "lat,lon" -> gridpoint data URL

// Real cloud cover for a place in the United States, from the National Weather Service.
// Returns a percent (0..100), or null when the place is outside the US or the service fails.
async function fetchNwsSkyCover(location) {
  const latitude = Number(location && location.latitude);
  const longitude = Number(location && location.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < 15 || latitude > 75 || longitude < -180 || longitude > -60) return null;
  const key = `${latitude.toFixed(3)},${longitude.toFixed(3)}`;
  let gridUrl = nwsGridCache.get(key);
  if (!gridUrl) {
    const points = await getJson(`${NWS_POINTS_URL}/${latitude.toFixed(4)},${longitude.toFixed(4)}`, 8000, NWS_HEADERS);
    gridUrl = points && points.properties && points.properties.forecastGridData;
    if (!gridUrl) return null;
    if (nwsGridCache.size >= 20) nwsGridCache.clear();
    nwsGridCache.set(key, gridUrl);
  }
  const grid = await getJson(gridUrl, 8000, NWS_HEADERS);
  const value = nwsSkyCoverAt(grid);
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
}

async function getJson(url, timeoutMs = 10_000, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json', ...headers } });
    if (!res.ok) throw new Error(`Weather service answered HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('Timed out waiting for the server');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function searchPlaces(query) {
  const q = String(query || '').trim().slice(0, 80);
  if (q.length < 2) return [];
  const data = await getJson(`${GEOCODE_URL}?name=${encodeURIComponent(q)}&count=6&language=en&format=json`);
  return (data.results || []).map((r) => ({
    name: r.name,
    region: r.admin1 || '',
    country: r.country || '',
    latitude: r.latitude,
    longitude: r.longitude,
  }));
}

/** Finds the approximate place from the internet address (only when the user asks). */
async function locateByIp() {
  const data = await getJson('https://ipwho.is/', 8000);
  const latitude = Number(data && data.latitude);
  const longitude = Number(data && data.longitude);
  if (!data || data.success === false || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new Error((data && data.message) || 'Could not find your location');
  }
  return {
    name: data.city || data.region || 'My location',
    region: data.region || '',
    country: data.country || '',
    latitude,
    longitude,
  };
}

async function fetchWeather(location, units = 'celsius') {
  const params = new URLSearchParams({
    latitude: String(location.latitude),
    longitude: String(location.longitude),
    current: 'temperature_2m,weather_code,precipitation,rain,showers,snowfall,wind_speed_10m,wind_direction_10m,cloud_cover,is_day',
    hourly: 'temperature_2m,weather_code,precipitation_probability',
    forecast_hours: '12',
    timezone: 'auto',
    temperature_unit: units,
    wind_speed_unit: 'kmh',
  });
  const [data, nwsPercent] = await Promise.all([
    getJson(`${FORECAST_URL}?${params}`),
    fetchNwsSkyCover(location).catch(() => null),
  ]);
  const current = data.current;
  // NWS sky cover follows local conditions better than Open-Meteo's global model, so use it
  // when it is there. Open-Meteo's cloud cover is the fallback.
  const coverPercent = Number.isFinite(nwsPercent) ? nwsPercent : current.cloud_cover;
  const cover = cloudCover(current.weather_code, coverPercent);
  let now = describe(current.weather_code);
  if (now.weather === 'clear') {
    if ((current.snowfall || 0) > 0) {
      now = { description: 'Light snow', weather: 'snow', intensity: Math.min(0.85, 0.25 + (current.snowfall || 0) * 0.3) };
    } else if ((current.rain || 0) > 0 || (current.showers || 0) > 0 || (current.precipitation || 0) > 0) {
      const mm = Math.max(current.rain || 0, current.showers || 0, current.precipitation || 0);
      now = { description: 'Light rain', weather: 'rain', intensity: Math.min(0.9, 0.25 + mm * 0.2) };
    } else if (current.weather_code <= 2) {
      // Dry sky: the words follow the cloud cover, so "Clear" never shows with clouds out.
      now = { ...now, description: skyWords(cover) };
    }
  }
  const h = data.hourly || {};
  const hourly = (h.time || []).map((time, i) => ({
    time, // local time at the place, e.g. "2026-11-07T14:00"
    temperature: h.temperature_2m[i],
    code: h.weather_code[i],
    precipitationProbability: h.precipitation_probability ? h.precipitation_probability[i] : null,
    ...describe(h.weather_code[i]),
  }));
  return {
    location,
    units,
    temperature: current.temperature_2m,
    code: current.weather_code,
    description: now.description,
    isDay: current.is_day === 1,
    cloudCover: cover,
    scene: { weather: now.weather, intensity: now.intensity },
    wind: {
      speed: current.wind_speed_10m,
      direction: current.wind_direction_10m,
      screen: screenWind(current.wind_speed_10m, current.wind_direction_10m),
      cloud: cloudDrift(current.wind_speed_10m, current.wind_direction_10m),
    },
    hourly,
    source: 'Open-Meteo',
    fetchedAt: Date.now(),
  };
}

/** Keeps the weather for one place fresh. Emits 'update' (data) and 'error' (message). */
class WeatherService extends EventEmitter {
  constructor() {
    super();
    this.location = null;
    this.units = 'celsius';
    this.timer = null;
    this.retryTimer = null;
    this.data = null;
  }

  configure(location, units) {
    const changed = JSON.stringify([location, units]) !== JSON.stringify([this.location, this.units]);
    this.location = location;
    this.units = units;
    if (changed) {
      this.data = null;
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.refresh();
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.refresh(), REFRESH_MS);
    this.refresh();
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.retryTimer);
    this.timer = null;
    this.retryTimer = null;
  }

  async refresh() {
    if (!this.location) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const { location, units } = this;
    try {
      const data = await fetchWeather(location, units);
      if (location !== this.location || units !== this.units) return; // changed while we waited
      this.data = data;
      this.emit('update', data);
    } catch (err) {
      if (location !== this.location || units !== this.units) return;
      this.emit('error', err.message);
      // Keep the last good forecast and try again in one minute.
      this.retryTimer = setTimeout(() => this.refresh(), 60_000);
    }
  }
}

module.exports = { WeatherService, searchPlaces, locateByIp, fetchWeather, seasonalWeather, screenWind, cloudDrift, cloudCover, skyWords, nwsSkyCoverAt, describe };

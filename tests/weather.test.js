const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, seasonalWeather, screenWind, cloudDrift, cloudCover, skyWords, nwsSkyCoverAt, fetchWeather, locateByIp, WeatherService } = require('../src/main/weather');

test('describe maps weather codes to scenes', () => {
  assert.deepEqual(describe(0), { description: 'Clear', weather: 'clear', intensity: 0 });
  assert.deepEqual(describe(71), { description: 'Light snow', weather: 'snow', intensity: 0.25 });
  assert.deepEqual(describe(95), { description: 'Thunderstorm', weather: 'storm', intensity: 0.7 });
  assert.deepEqual(describe(999), { description: 'Unknown', weather: 'clear', intensity: 0 });
});

test('seasonalWeather follows the hemisphere', () => {
  assert.equal(seasonalWeather(new Date(2026, 3, 1), 40), 'blossoms');
  assert.equal(seasonalWeather(new Date(2026, 9, 1), 40), 'leaves');
  assert.equal(seasonalWeather(new Date(2026, 0, 1), 40), 'clear');
  assert.equal(seasonalWeather(new Date(2026, 3, 1), -33), 'leaves');
});

test('screenWind turns wind direction into a sideways push', () => {
  assert.equal(screenWind(40, 270), 1);
  assert.equal(screenWind(20, 90), -0.5);
  assert.ok(screenWind(0, 180) === 0);
});

test('cloudDrift follows real wind speed and direction', () => {
  // 20 km/h from the west blows to the right, about 7 px/s on a 1920 px wide screen.
  assert.ok(Math.abs(cloudDrift(20, 270) * 1920 - 7.1) < 0.2);
  assert.ok(cloudDrift(20, 90) < -0.003 && cloudDrift(20, 90) > -0.004);
  assert.ok(Math.abs(cloudDrift(20, 0)) < 1e-6);
  assert.equal(cloudDrift(0, 270), 0);
  assert.ok(cloudDrift(40, 270) > cloudDrift(20, 270));
});

test('cloudCover uses the feed percent and falls back to the weather code', () => {
  assert.equal(cloudCover(3, 75), 0.75);
  assert.equal(cloudCover(0, 0), 0);
  assert.equal(cloudCover(0, 140), 1);
  assert.equal(cloudCover(0), 0);
  assert.equal(cloudCover(3, null), 0.95);
  assert.ok(cloudCover(2) > cloudCover(0) && cloudCover(2) < cloudCover(3));
});

test('skyWords and nwsSkyCoverAt read NWS sky cover', () => {
  assert.equal(skyWords(0.05), 'Clear');
  assert.equal(skyWords(0.3), 'Partly cloudy');
  assert.equal(skyWords(0.6), 'Mostly cloudy');
  assert.equal(skyWords(0.9), 'Overcast');
  const now = Date.parse('2026-12-20T05:30:00Z');
  const grid = {
    properties: {
      skyCover: {
        values: [
          { validTime: '2026-12-20T04:00:00+00:00/PT1H', value: 10 },
          { validTime: '2026-12-20T05:00:00+00:00/PT1H', value: 39 },
          { validTime: '2026-12-20T06:00:00+00:00/2026-12-20T08:00:00+00:00', value: 75 },
        ],
      },
    },
  };
  assert.equal(nwsSkyCoverAt(grid, now), 39);
  assert.equal(nwsSkyCoverAt(grid, Date.parse('2026-12-20T06:30:00Z')), 75);
  assert.equal(nwsSkyCoverAt(grid, Date.parse('2026-12-20T09:00:00Z')), null);
  assert.equal(nwsSkyCoverAt({}, now), null);
});

test('fetchWeather uses NWS sky cover for clouds and words when available', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  const hourStart = Math.floor(Date.now() / 3600000) * 3600000;
  global.fetch = async (url) => {
    const text = String(url);
    calls.push(text);
    if (text.startsWith('https://api.weather.gov/points/')) {
      return { ok: true, json: async () => ({ properties: { forecastGridData: 'https://api.weather.gov/gridpoints/TEST/1,1' } }) };
    }
    if (text.startsWith('https://api.weather.gov/gridpoints/')) {
      return {
        ok: true,
        json: async () => ({
          properties: { skyCover: { values: [{ validTime: `${new Date(hourStart).toISOString()}/PT1H`, value: 60 }] } },
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        current: {
          temperature_2m: -2,
          weather_code: 1,
          precipitation: 0,
          rain: 0,
          showers: 0,
          snowfall: 0,
          wind_speed_10m: 20,
          wind_direction_10m: 270,
          cloud_cover: 19,
          is_day: 0,
        },
        hourly: {
          time: ['2026-12-16T10:00'],
          temperature_2m: [-2],
          weather_code: [71],
          precipitation_probability: [70],
        },
      }),
    };
  };
  try {
    const data = await fetchWeather({ name: 'Connellsville', latitude: 40.01785, longitude: -79.58948 }, 'celsius');
    assert.equal(data.scene.weather, 'clear');
    assert.equal(data.scene.intensity, 0);
    assert.equal(data.description, 'Mostly cloudy');
    assert.equal(data.cloudCover, 0.6); // NWS, not Open-Meteo's 19%
    assert.ok(calls.some((url) => url.includes('cloud_cover')));
    assert.ok(calls.some((url) => url.includes('api.weather.gov/points/')));
    assert.ok(!calls.some((url) => url.includes('wttr.in')));
    assert.equal(data.hourly[0].weather, 'snow');
    assert.equal(data.hourly[0].precipitationProbability, 70);
    assert.equal(data.wind.speed, 20);
    assert.equal(data.wind.screen, 0.5);
    assert.ok(Math.abs(data.wind.cloud - 0.0037) < 0.0002);
    assert.equal(data.source, 'Open-Meteo');
  } finally {
    global.fetch = originalFetch;
  }
});

test('fetchWeather falls back to Open-Meteo cloud cover outside the US or on NWS failure', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('api.weather.gov')) throw new Error('NWS is down');
    return {
      ok: true,
      json: async () => ({
        current: {
          temperature_2m: 10,
          weather_code: 0,
          precipitation: 0,
          rain: 0,
          showers: 0,
          snowfall: 0,
          wind_speed_10m: 5,
          wind_direction_10m: 0,
          cloud_cover: 30,
          is_day: 1,
        },
        hourly: { time: [], temperature_2m: [], weather_code: [], precipitation_probability: [] },
      }),
    };
  };
  try {
    const data = await fetchWeather({ name: 'Test', latitude: 40, longitude: -79 }, 'celsius');
    assert.equal(data.cloudCover, 0.3);
    assert.equal(data.description, 'Partly cloudy');
    assert.ok(calls.some((url) => url.includes('api.weather.gov')));

    calls.length = 0;
    const paris = await fetchWeather({ name: 'Paris', latitude: 48.85, longitude: 2.35 }, 'celsius');
    assert.equal(paris.cloudCover, 0.3);
    assert.ok(!calls.some((url) => url.includes('api.weather.gov')));
  } finally {
    global.fetch = originalFetch;
  }
});

test('fetchWeather still shows rain or snow when Open-Meteo reports precipitation', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      current: { temperature_2m: 1, weather_code: 0, precipitation: 0.4, rain: 0.4, showers: 0, snowfall: 0, wind_speed_10m: 5, wind_direction_10m: 0, cloud_cover: 90, is_day: 1 },
      hourly: { time: ['2026-12-16T10:00'], temperature_2m: [1], weather_code: [61], precipitation_probability: [80] },
    }),
  });
  try {
    const data = await fetchWeather({ name: 'Test', latitude: 40, longitude: -79 }, 'celsius');
    assert.equal(data.scene.weather, 'rain');
    assert.ok(data.scene.intensity > 0.25);
  } finally {
    global.fetch = originalFetch;
  }
});

test('locateByIp returns a place from the internet address', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ success: true, city: 'Paris', region: 'Île-de-France', country: 'France', latitude: 48.85, longitude: 2.35 }),
  });
  try {
    assert.deepEqual(await locateByIp(), {
      name: 'Paris',
      region: 'Île-de-France',
      country: 'France',
      latitude: 48.85,
      longitude: 2.35,
    });
  } finally {
    global.fetch = originalFetch;
  }
});

test('locateByIp rejects failed lookups', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ success: false, message: 'reserved range' }) });
  try {
    await assert.rejects(locateByIp(), /reserved range/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('WeatherService keeps the last forecast and recovers after an error', async () => {
  const originalFetch = global.fetch;
  const service = new WeatherService();
  const events = [];
  service.on('update', (data) => events.push(['update', data]));
  service.on('error', (msg) => events.push(['error', msg]));
  try {
    global.fetch = async () => { throw new Error('offline'); };
    service.configure({ name: 'Test', latitude: 40, longitude: -79 }, 'celsius');
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(events.some((e) => e[0] === 'error'));
    service.data = { stale: true };
    global.fetch = async () => ({
      ok: true,
      json: async () => ({
        current: { temperature_2m: 2, weather_code: 71, wind_speed_10m: 5, wind_direction_10m: 0, is_day: 1 },
        hourly: { time: ['2026-12-16T10:00'], temperature_2m: [2], weather_code: [71], precipitation_probability: [80] },
      }),
    });
    await service.refresh();
    assert.ok(events.some((e) => e[0] === 'update' && e[1].source === 'Open-Meteo'));
    service.configure(null, 'celsius');
    service.stop();
  } finally {
    service.stop();
    global.fetch = originalFetch;
  }
});

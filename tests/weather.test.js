const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, seasonalWeather, screenWind, fetchWeather } = require('../src/main/weather');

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

test('fetchWeather parses forecast data and falls back to wttr when clear', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('wttr.in')) {
      return {
        ok: true,
        json: async () => ({
          current_condition: [{ weatherCode: '179', precipMM: '0.0', temp_C: '-1', weatherDesc: [{ value: 'Light snow' }] }],
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        current: {
          temperature_2m: -2,
          weather_code: 0,
          precipitation: 0,
          rain: 0,
          showers: 0,
          snowfall: 0,
          wind_speed_10m: 20,
          wind_direction_10m: 270,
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
    const data = await fetchWeather({ name: 'Test', latitude: 40, longitude: -79 }, 'celsius');
    assert.equal(data.scene.weather, 'snow');
    assert.equal(data.scene.intensity, 0.35);
    assert.equal(data.hourly[0].weather, 'snow');
    assert.equal(data.hourly[0].precipitationProbability, 70);
    assert.equal(data.wind.speed, 20);
    assert.equal(data.wind.screen, 0.5);
    assert.ok(calls.some((url) => url.includes('wttr.in')));
  } finally {
    global.fetch = originalFetch;
  }
});

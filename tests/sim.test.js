const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadEngine() {
  const ctx = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'createRadialGradient' || prop === 'createLinearGradient') {
          return () => ({ addColorStop() {} });
        }
        return () => {};
      },
      set() {
        return true;
      },
    },
  );
  const makeCanvas = () => ({ width: 0, height: 0, style: {}, getContext: () => ctx });
  const canvas = makeCanvas();
  const sandbox = {
    window: {},
    document: { createElement: () => makeCanvas() },
    performance,
    console,
    Image: class {
      set src(value) {
        this._src = value;
      }
    },
  };
  sandbox.window.PanefallPlow = class {
    step() {}
    reset() {}
    trigger() {}
  };
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'sim.js'), 'utf8');
  vm.runInContext(code, sandbox);
  const { Engine } = sandbox.window.Panefall;
  const engine = new Engine(canvas);
  engine.resize(1280, 720, 1);
  return engine;
}

test('cloud amount changes the number of clouds', () => {
  const engine = loadEngine();
  engine.setSettings({ clouds: true, cloudAmount: 0.5, cloudSpeed: 1, wind: 0 });
  engine.stepClouds(0.016);
  assert.equal(engine.clouds.length, 2);
  engine.setSettings({ cloudAmount: 2 });
  engine.stepClouds(0.016);
  assert.equal(engine.clouds.length, 8);
  engine.setSettings({ cloudAmount: 0.25 });
  engine.stepClouds(0.016);
  assert.equal(engine.clouds.length, 2);
});

test('cloud speed scales drift and wind pushes clouds', () => {
  const engine = loadEngine();
  engine.setSettings({ clouds: true, cloudAmount: 1, cloudSpeed: 1, wind: 0 });
  engine.stepClouds(0.016);
  const c = engine.clouds[0];
  c.x = 500;
  c.y = 50;

  engine.wind = 0;
  engine.stepClouds(1);
  const slow = c.x - 500;
  assert.ok(slow > 0);

  c.x = 500;
  engine.setSettings({ cloudSpeed: 2 });
  engine.wind = 0;
  engine.stepClouds(1);
  const fast = c.x - 500;
  assert.ok(Math.abs(fast - slow * 2) < 0.001);

  c.x = 500;
  engine.wind = 70;
  engine.stepClouds(1);
  const windy = c.x - 500;
  assert.ok(Math.abs(windy - (fast + 70 * 0.35)) < 0.001);
});

test('low power mode makes fewer particles', () => {
  const engine = loadEngine();
  engine.warm = true;
  engine.setSettings({ weather: 'snow', intensity: 0.8, lowPower: false, clouds: false, paused: false });
  engine.particles = [];
  engine.spawnCarry = 0;
  engine.step(1);
  const normal = engine.particles.length;
  engine.setSettings({ lowPower: true });
  engine.particles = [];
  engine.spawnCarry = 0;
  engine.step(1);
  const low = engine.particles.length;
  assert.ok(normal > 0);
  assert.ok(low < normal * 0.6, `expected fewer particles in low power (${low} vs ${normal})`);
});

test('live weather moves clouds at the real wind speed', () => {
  const engine = loadEngine();
  engine.setSettings({ clouds: true, cloudAmount: 0.5, cloudSpeed: 1, wind: 0, cloudWind: 0.004 });
  engine.stepClouds(0.016);
  const c = engine.clouds[0];
  c.x = 500;
  engine.wind = 70; // weather wind already comes in through cloudWind; do not add it twice
  engine.stepClouds(1);
  const right = c.x - 500;
  assert.ok(right > 0);

  c.x = 500;
  engine.setSettings({ cloudSpeed: 2 });
  engine.stepClouds(1);
  const fast = c.x - 500;
  assert.ok(Math.abs(fast - right * 2) < 0.001);

  c.x = 500;
  engine.setSettings({ cloudWind: -0.004 });
  engine.stepClouds(1);
  assert.ok(c.x - 500 < 0);
});

test('cloud layer mode only moves clouds, not weather particles', () => {
  const engine = loadEngine();
  engine.warm = true;
  engine.particles = [];
  engine.spawnCarry = 0;
  engine.setSettings({ weather: 'snow', intensity: 1, clouds: true, cloudAmount: 1, paused: false, cloudLayerOnly: true });
  engine.step(1);
  assert.equal(engine.particles.length, 0);
  assert.ok(engine.clouds.length > 0);
});

test('live cloud cover sets the number of clouds and skips a clear sky', () => {
  const engine = loadEngine();
  engine.setSettings({ clouds: true, cloudAmount: 1, cloudSpeed: 1, wind: 0, cloudCover: 0 });
  engine.stepClouds(0.016);
  assert.equal(engine.clouds.length, 0);

  engine.setSettings({ cloudCover: 0.5 });
  engine.stepClouds(0.016);
  assert.equal(engine.clouds.length, 4); // 1280 px wide × 50% cover

  engine.setSettings({ cloudAmount: 2 });
  engine.stepClouds(0.016);
  assert.equal(engine.clouds.length, 8);

  engine.setSettings({ cloudCover: 1, cloudAmount: 1 });
  engine.stepClouds(0.016);
  assert.equal(engine.clouds.length, 8);

  engine.setSettings({ cloudCover: 0.25 });
  engine.stepClouds(0.016);
  assert.equal(engine.clouds.length, 2);

  // Manual mode keeps using cloud amount alone.
  engine.setSettings({ cloudCover: null });
  engine.stepClouds(0.016);
  assert.equal(engine.clouds.length, 4);
});

test('cloud depth gives different sizes and speeds', () => {
  const engine = loadEngine();
  engine.setSettings({ clouds: true, cloudAmount: 2, cloudSpeed: 1, wind: 0 });
  engine.stepClouds(0.016);
  const scales = engine.clouds.map((c) => c.scale);
  const speeds = engine.clouds.map((c) => c.speed);
  assert.ok(Math.min(...scales) >= 0.58 && Math.max(...scales) <= 1.3);
  assert.ok(Math.min(...speeds) >= 3.6 && Math.max(...speeds) <= 24.2);
  assert.ok(Math.max(...speeds) > Math.min(...speeds));
});

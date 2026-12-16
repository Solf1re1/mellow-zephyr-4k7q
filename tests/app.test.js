const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadApp() {
  const calls = [];
  const listeners = {};
  const bodyClasses = new Set();
  const canvas = {
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    setPointerCapture() {},
  };
  const engine = {
    origin: { x: 0, y: 0 },
    resize: (...args) => calls.push(['resize', ...args]),
    setOrigin: (x, y) => {
      engine.origin = { x, y };
      calls.push(['setOrigin', x, y]);
    },
    setDesktop: (...args) => calls.push(['setDesktop', ...args]),
    setSettings: (...args) => calls.push(['setSettings', ...args]),
    setWindows: (...args) => calls.push(['setWindows', ...args]),
    setPointer: (...args) => calls.push(['setPointer', ...args]),
    clearAll: () => calls.push(['clearAll']),
    plow: { trigger: () => calls.push(['plow']) },
    buildSnowman: (...args) => calls.push(['buildSnowman', ...args]),
    throwSnowball: (...args) => calls.push(['throwSnowball', ...args]),
    gust: () => calls.push(['gust']),
    thunder: () => calls.push(['thunder']),
    brush: (...args) => calls.push(['brush', ...args]),
    throwFrom: (...args) => calls.push(['throwFrom', ...args]),
    clearCanvas: () => calls.push(['clearCanvas']),
    step: () => {},
    draw: () => {},
  };
  const bridgeHandlers = {};
  const bridge = {
    onDisplay: (fn) => (bridgeHandlers.display = fn),
    onSettings: (fn) => (bridgeHandlers.settings = fn),
    onWindows: (fn) => (bridgeHandlers.windows = fn),
    onPointer: (fn) => (bridgeHandlers.pointer = fn),
    onCommand: (fn) => (bridgeHandlers.command = fn),
    onPlay: (fn) => (bridgeHandlers.play = fn),
    onSound: (fn) => (bridgeHandlers.sound = fn),
  };
  const sandbox = {
    window: {
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      addEventListener() {},
      Panefall: {
        Engine: class {
          constructor() {
            return engine;
          }
        },
        WEATHERS: ['snow', 'rain', 'storm', 'leaves', 'blossoms', 'clear'],
      },
      panefall: bridge,
    },
    document: {
      getElementById: (id) => (id === 'weather' ? canvas : null),
      body: {
        classList: {
          toggle(name, on) {
            if (on) bodyClasses.add(name);
            else bodyClasses.delete(name);
          },
        },
      },
    },
    performance,
    requestAnimationFrame: () => 0,
    console,
  };
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  vm.runInContext(code, sandbox);
  return { calls, bridgeHandlers, bodyClasses, listeners };
}

test('display and settings bridge update the engine', () => {
  const { calls, bridgeHandlers } = loadApp();
  bridgeHandlers.display({
    id: 1,
    bounds: { x: -1366, y: 1046 },
    desktop: { x: -1366, y: 0, width: 3926, height: 1440 },
  });
  assert.ok(calls.some((c) => c[0] === 'setOrigin' && c[1] === -1366 && c[2] === 1046));
  assert.ok(calls.some((c) => c[0] === 'setDesktop'));
  bridgeHandlers.settings({ paused: false, fps: 60 });
  assert.ok(calls.some((c) => c[0] === 'setSettings'));
});

test('commands run toys and Play mode toggles body class', () => {
  const { calls, bridgeHandlers, bodyClasses, listeners } = loadApp();
  bridgeHandlers.display({ id: 1, bounds: { x: 100, y: 50 } });

  bridgeHandlers.command({ name: 'snowman', at: { x: 150, y: 90 } });
  const snowman = calls.find((c) => c[0] === 'buildSnowman');
  assert.equal(snowman[0], 'buildSnowman');
  assert.equal(snowman[1].x, 50);
  assert.equal(snowman[1].y, 40);
  bridgeHandlers.command({ name: 'snowball' });
  assert.ok(calls.some((c) => c[0] === 'throwSnowball'));
  bridgeHandlers.command('clear');
  assert.ok(calls.some((c) => c[0] === 'clearAll'));
  bridgeHandlers.command({ name: 'gust' });
  assert.ok(calls.some((c) => c[0] === 'gust'));
  bridgeHandlers.command({ name: 'thunder' });
  assert.ok(calls.some((c) => c[0] === 'thunder'));
  bridgeHandlers.command({ name: 'plow' });
  assert.ok(calls.some((c) => c[0] === 'plow'));

  bridgeHandlers.play(true);
  assert.ok(bodyClasses.has('play'));
  listeners.pointerdown[0]({ pointerId: 1, clientX: 100, clientY: 100 });
  listeners.pointermove[0]({ clientX: 140, clientY: 110 });
  assert.ok(calls.some((c) => c[0] === 'brush'));
  listeners.pointerup[0]({ clientX: 140, clientY: 110 });
  assert.ok(calls.some((c) => c[0] === 'throwFrom'));
  listeners.dblclick[0]({ clientX: 200, clientY: 200 });
  assert.ok(calls.some((c) => c[0] === 'buildSnowman' && c[1].x === 200));
  bridgeHandlers.play(false);
  assert.ok(!bodyClasses.has('play'));
});

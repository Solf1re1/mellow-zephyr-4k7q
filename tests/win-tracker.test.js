const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');
const WinWindowTracker = require('../src/main/win-tracker');

const parse = WinWindowTracker.parseTrackerLine;
const HELPER = path.join(__dirname, '..', 'build', 'bin', 'panefall-window-tracker.exe');

test('parses a single taskbar rect', () => {
  const report = parse(JSON.stringify({ w: [[101, 10, 20, 800, 600]], m: [], d: [0, 1392, 2560, 48], k: 1, ax: true }));
  assert.deepEqual(report.windows, [{ id: 101, x: 10, y: 20, w: 800, h: 600 }]);
  assert.deepEqual(report.dock, { x: 0, y: 1392, w: 2560, h: 48 });
  assert.equal(report.keyActive, true);
  assert.equal(report.accessibility, true);
});

test('parses multiple taskbars and ignores a hidden taskbar', () => {
  const multi = parse(JSON.stringify({ w: [], m: [], d: [[0, 1392, 2560, 48], [-1366, 720, 1366, 48]], k: 0, ax: true }));
  assert.equal(multi.dock.length, 2);
  assert.deepEqual(multi.dock[1], { x: -1366, y: 720, w: 1366, h: 48 });
  const hidden = parse(JSON.stringify({ w: [], m: [], d: [], k: 0, ax: true }));
  assert.equal(hidden.dock, null);
});

test('rejects invalid helper lines', () => {
  assert.equal(parse('not json'), null);
});

test('native helper emits a valid snapshot', { skip: !fs.existsSync(HELPER) }, async () => {
  const child = spawn(HELPER, ['--exclude-pid', String(process.pid)], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  try {
    const line = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('helper timed out')), 4000);
      const rl = readline.createInterface({ input: child.stdout });
      rl.once('line', (value) => {
        clearTimeout(timer);
        rl.close();
        resolve(value);
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    const report = parse(line);
    assert.ok(report);
    assert.ok(Array.isArray(report.windows));
    if (report.dock) {
      const docks = Array.isArray(report.dock) ? report.dock : [report.dock];
      for (const d of docks) {
        assert.ok(d.w > 0 && d.h > 0);
      }
    }
  } finally {
    child.stdin.end();
    child.kill();
  }
});

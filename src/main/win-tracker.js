// Runs the native Windows window tracker (build/bin/panefall-window-tracker.exe)
// and turns its JSON lines into 'update' events: { windows, menubars, dock, accessibility }.
const { app } = require('electron');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

function helperPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'bin', 'panefall-window-tracker.exe')
    : path.join(__dirname, '..', '..', 'build', 'bin', 'panefall-window-tracker.exe');
}

const rect = ([x, y, w, h]) => ({ x, y, w, h });

/** Turns one JSON line from the native helper into a tracker report, or null if it is not valid. */
function parseTrackerLine(line) {
  let raw;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  let dock = null;
  if (Array.isArray(raw.d)) {
    if (raw.d.length > 0 && Array.isArray(raw.d[0])) {
      dock = raw.d.map(rect);
    } else if (raw.d.length === 4 && typeof raw.d[0] === 'number') {
      dock = rect(raw.d);
    }
  }
  return {
    windows: (raw.w || []).map(([id, x, y, w, h]) => ({ id, x, y, w, h })),
    menubars: (raw.m || []).map(rect),
    dock,
    keyActive: Boolean(raw.k),
    accessibility: true,
  };
}

class WinWindowTracker extends EventEmitter {
  constructor() {
    super();
    this.child = null;
    this.running = false;
    this.crashes = [];
    this.restartTimer = null;
    this.overlays = new Set();
    this.cloudWaiters = new Map(); // hwnd -> resolve(ok) while attaching a desktop cloud window
    this.status = { state: 'stopped', binary: helperPath(), message: '' };
  }

  setStatus(state, message = '') {
    this.status = { state, binary: helperPath(), message };
    this.emit('status', this.status);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.spawn();
  }

  stop() {
    this.running = false;
    clearTimeout(this.restartTimer);
    if (this.child) {
      try {
        this.child.stdin.end();
        this.child.kill();
      } catch {}
      this.child = null;
    }
    this.failCloudWaiters();
    this.setStatus('stopped');
  }

  failCloudWaiters() {
    for (const done of [...this.cloudWaiters.values()]) done(false);
    this.cloudWaiters.clear();
  }

  /** Parents a hidden cloud window to the desktop layer behind icons. Resolves true when attached. */
  attachCloud(hwnd, bounds) {
    return new Promise((resolve) => {
      const key = String(hwnd);
      if (!this.child) return resolve(false);
      const timer = setTimeout(() => done(false), 1500);
      const done = (ok) => {
        clearTimeout(timer);
        if (this.cloudWaiters.get(key) === done) this.cloudWaiters.delete(key);
        resolve(ok);
      };
      this.cloudWaiters.set(key, done);
      try {
        const { x, y, width, height } = bounds;
        this.child.stdin.write(`cloud ${key} ${Math.round(x)} ${Math.round(y)} ${Math.round(width)} ${Math.round(height)}\n`);
      } catch {
        done(false);
      }
    });
  }

  pressMediaKey(action) {
    if (!this.child || !['playpause', 'next', 'previous'].includes(action)) return false;
    try {
      this.child.stdin.write(`media ${action}\n`);
      return true;
    } catch {
      return false;
    }
  }

  setWallpaper(file) {
    if (!this.child) return false;
    try {
      this.child.stdin.write(`wallpaper ${file}\n`);
      return true;
    } catch {
      return false;
    }
  }

  registerOverlay(hwnd) {
    if (!hwnd) return;
    const key = String(hwnd);
    this.overlays.add(key);
    if (this.child) {
      try {
        this.child.stdin.write(`overlay ${key}\n`);
      } catch {}
    }
  }

  unregisterOverlay(hwnd) {
    if (!hwnd) return;
    const key = String(hwnd);
    if (!this.overlays.delete(key)) return;
    if (this.child) {
      try {
        this.child.stdin.write(`unoverlay ${key}\n`);
      } catch {}
    }
  }

  restart() {
    this.stop();
    this.start();
  }

  spawn() {
    const bin = helperPath();
    if (!fs.existsSync(bin)) {
      console.warn(`[panefall] window tracker not found at ${bin}. Weather will only collect along the bottom of the screen.`);
      this.running = false;
      this.setStatus('missing', 'Window tracker file not found');
      return;
    }
    this.setStatus('starting');
    const child = spawn(bin, ['--exclude-pid', String(process.pid)], {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    });
    this.child = child;
    this.setStatus('running');

    for (const h of this.overlays) {
      try {
        child.stdin.write(`overlay ${h}\n`);
      } catch {}
    }

    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      const cloud = /^cloud:(-?\d+):([01])$/.exec(line);
      if (cloud) {
        const done = this.cloudWaiters.get(cloud[1]);
        if (done) done(cloud[2] === '1');
        return;
      }
      const report = parseTrackerLine(line);
      if (report) this.emit('update', report);
    });

    child.on('error', (err) => {
      console.error('[panefall] window tracker failed to start:', err.message);
      this.setStatus('error', err.message);
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = null;
      this.failCloudWaiters();
      if (!this.running) return;
      const now = Date.now();
      this.crashes = this.crashes.filter((t) => now - t < 60_000).concat(now);
      if (this.crashes.length > 5) {
        console.error('[panefall] window tracker keeps exiting; giving up. Weather will only collect along the bottom of the screen.');
        this.running = false;
        this.setStatus('failed', 'Window tracker keeps exiting');
        return;
      }
      this.setStatus('restarting', 'Window tracker closed; restarting');
      this.restartTimer = setTimeout(() => this.spawn(), 1000);
    });
  }
}

module.exports = WinWindowTracker;
module.exports.parseTrackerLine = parseTrackerLine;
module.exports.helperPath = helperPath;

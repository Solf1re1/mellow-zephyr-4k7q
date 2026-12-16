// UI smoke test: starts Panefall with a temporary profile and drives the real Control Center,
// Quick Panel and overlay windows over the Chrome DevTools Protocol.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PORT = 9333;
const electronPath = require('electron');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(1000, () => req.destroy(new Error('timeout')));
  });
}

async function waitForTarget(match, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      const target = list.find((t) => t.type === 'page' && match(t.url));
      if (target) return target;
    } catch {}
    await sleep(150);
  }
  throw new Error('Timed out waiting for a CDP target');
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(msg.params.exceptionDetails.text || 'exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        this.consoleErrors.push(msg.params.args.map((a) => a.value || a.description || '').join(' '));
      }
    });
  }

  async init() {
    await this.ready;
    await this.send('Runtime.enable');
    return this;
  }

  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  async eval(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'panefall-ui-'));
  const child = spawn(electronPath, [ROOT, '.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`], {
    cwd: ROOT,
    env: { ...process.env, PANEFALL_DEBUG_DIR: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => (logs += d));
  child.stderr.on('data', (d) => (logs += d));
  const clients = [];
  try {
    // Control Center
    const controlTarget = await waitForTarget((url) => url.endsWith('/src/control/index.html'));
    const control = await new Cdp(controlTarget.webSocketDebuggerUrl).init();
    clients.push(control);
    await sleep(700);
    await control.eval('new Promise((resolve) => setTimeout(resolve, 600))');

    const initial = await control.eval('window.panefall.getState()');
    assert.equal(initial.platform, 'win32');

    const state = await control.eval(`(async () => {
      await window.panefall.update({ mode: 'manual', weather: 'snow', paused: false, clouds: true, cloudAmount: 1.5, cloudSpeed: 2, lowPower: false });
      await new Promise((resolve) => setTimeout(resolve, 250));
      return {
        status: document.querySelector('#status').textContent,
        nowPlayingHidden: document.querySelector('#now-playing-row').hidden,
        mediaRowHidden: document.querySelector('#media-keys-row').hidden,
        menuBarHidden: document.querySelector('#menu-bar-temp-row').hidden,
        cloudAmount: document.querySelector('output[data-for="cloudAmount"]').textContent,
        cloudSpeed: document.querySelector('output[data-for="cloudSpeed"]').textContent,
        hasLowPower: Boolean(document.querySelector('[data-setting="lowPower"]')),
        musicTitle: document.querySelector('#media-keys-title').textContent,
        diagText: document.querySelector('#diag').textContent,
        locateExists: Boolean(document.querySelector('#locate')),
      };
    })()`);
    assert.match(state.status, /Snowing/);
    assert.equal(state.nowPlayingHidden, false);
    assert.equal(state.mediaRowHidden, false);
    assert.equal(state.menuBarHidden, true);
    assert.equal(state.cloudAmount, '150%');
    assert.equal(state.cloudSpeed, '×2.0');
    assert.equal(state.hasLowPower, true);
    assert.equal(state.musicTitle, 'Control music');
    assert.match(state.diagText, /Window tracker/);
    assert.equal(state.locateExists, true);

    const cloudsOff = await control.eval(`(async () => {
      await window.panefall.update({ clouds: false });
      await new Promise((resolve) => setTimeout(resolve, 150));
      const off = document.querySelector('[data-setting="cloudAmount"]').disabled;
      await window.panefall.update({ clouds: true });
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { off, on: document.querySelector('[data-setting="cloudAmount"]').disabled };
    })()`);
    assert.equal(cloudsOff.off, true);
    assert.equal(cloudsOff.on, false);

    const lowPower = await control.eval(`(async () => {
      const s = await window.panefall.update({ lowPower: true });
      const on = s.settings.lowPower;
      const back = await window.panefall.update({ lowPower: false });
      return { on, off: back.settings.lowPower };
    })()`);
    assert.deepEqual(lowPower, { on: true, off: false });

    // Overlay window reacts to Play mode.
    const overlayTarget = await waitForTarget((url) => url.endsWith('/src/renderer/index.html'));
    const overlay = await new Cdp(overlayTarget.webSocketDebuggerUrl).init();
    clients.push(overlay);
    await sleep(400);
    await control.eval(`window.panefall.command('play')`);
    await sleep(450);
    const playMode = await control.eval(`window.panefall.getState().then((s) => s.playMode)`);
    const overlayOn = await overlay.eval(`({ canvas: Boolean(document.querySelector('#weather')), play: document.body.classList.contains('play') })`);
    assert.equal(playMode, true);
    assert.equal(overlayOn.canvas, true);
    assert.equal(overlayOn.play, true);
    await control.eval(`window.panefall.command('play')`);
    await sleep(350);
    const overlayOff = await overlay.eval(`document.body.classList.contains('play')`);
    assert.equal(overlayOff, false);

    // Quick Panel
    await control.eval(`window.panefall.command('togglePanel')`);
    const panelTarget = await waitForTarget((url) => url.endsWith('/src/panel/index.html'));
    const panel = await new Cdp(panelTarget.webSocketDebuggerUrl).init();
    clients.push(panel);
    await sleep(700);
    const panelState = await panel.eval(`({
      musicHidden: document.querySelector('#music').hidden,
      title: document.querySelector('#track-title').textContent,
      playLabel: document.querySelector('#play-label').textContent,
      status: document.querySelector('#temp') ? document.querySelector('#temp').textContent : '',
    })`);
    assert.equal(panelState.musicHidden, false);
    assert.match(panelState.playLabel, /Play with the weather/);
    await control.eval(`window.panefall.command('hidePanel')`);
    await sleep(300);

    // Diagnostics: restart the tracker, confirm the log exists, and reset the temporary profile.
    const diag = await control.eval(`(async () => {
      const before = await window.panefall.getState();
      await window.panefall.command('restartTracker');
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const after = await window.panefall.getState();
      await window.panefall.command('resetSettings');
      await new Promise((resolve) => setTimeout(resolve, 300));
      const reset = await window.panefall.getState();
      return {
        logFile: before.diagnostics.logFile,
        trackerState: after.diagnostics.tracker.state,
        trackerSeen: Boolean(after.diagnostics.tracker.lastUpdateAt),
        cloudAfterReset: reset.settings.cloudAmount,
        lowPowerAfterReset: reset.settings.lowPower,
      };
    })()`);
    assert.ok(fs.existsSync(diag.logFile), 'log file should exist');
    assert.equal(diag.trackerState, 'running');
    assert.equal(diag.trackerSeen, true);
    assert.equal(diag.cloudAfterReset, 1);
    assert.equal(diag.lowPowerAfterReset, false);

    assert.deepEqual(control.exceptions, [], `Control Center exceptions: ${control.exceptions.join('; ')}`);
    assert.deepEqual(control.consoleErrors, [], `Control Center console errors: ${control.consoleErrors.join('; ')}`);
    assert.deepEqual(panel.exceptions, [], `Quick Panel exceptions: ${panel.exceptions.join('; ')}`);
    assert.deepEqual(panel.consoleErrors, [], `Quick Panel console errors: ${panel.consoleErrors.join('; ')}`);
    assert.deepEqual(overlay.exceptions, [], `Overlay exceptions: ${overlay.exceptions.join('; ')}`);
    console.log('UI smoke test passed.');
  } catch (err) {
    console.error('UI smoke test failed:', err.message);
    if (logs) console.error('App logs:\n' + logs.slice(-3000));
    process.exitCode = 1;
  } finally {
    for (const client of clients) client.close();
    try {
      child.kill();
    } catch {}
    await sleep(700);
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {}
  }
}

main();

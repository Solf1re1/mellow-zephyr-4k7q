// Panefall main process.
//   - one transparent, click-through overlay per display draws the weather
//   - the Control Center window is where people change everything
//   - a menu-bar icon (showing the live temperature) and global shortcuts for quick control
//   - a native helper reports where the other windows are (macOS today)
//   - live weather comes from Open-Meteo for the place the user picks
const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  globalShortcut,
  ipcMain,
  nativeImage,
  nativeTheme,
  powerMonitor,
  screen,
  shell,
  systemPreferences,
} = require('electron');
const path = require('path');
const isMac = process.platform === 'darwin';
const uiBackground = () => (nativeTheme.shouldUseDarkColors ? '#202020' : '#f3f3f3');
const settingsStore = require('./settings');
const WindowTracker = isMac ? require('./mac-tracker') : require('./win-tracker');
const media = require('./media');
const log = require('./log');
const { WeatherService, searchPlaces, locateByIp, seasonalWeather } = require('./weather');
const { createUpdater } = require('./updater');

const ROOT = path.join(__dirname, '..', '..');
const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_DIR);
const PRELOAD = path.join(__dirname, '..', 'preload.js');
const CYCLE = ['snow', 'rain', 'storm', 'leaves', 'blossoms'];
const LABELS = { snow: 'Snow', rain: 'Rain', storm: 'Storm', leaves: 'Autumn Leaves', blossoms: 'Blossoms', clear: 'Calm' };

let settings = { ...settingsStore.DEFAULTS };
let tray = null;
let tracker = null;
let control = null;
let lastReport = null;
let onBattery = false;
let accessibilityPoll = null;
let weatherData = null;
let weatherError = null;
let lastAlertAt = 0;
let shortcutStatus = [];
let pointerTimer = null;
let lastPointer = null;
let panel = null; // the Quick Panel
let panelHiddenAt = 0;
let nowPlayingInfo = null;
let mediaTimer = null;
let mediaPolling = false;
let systemPaused = false;
let trackerLastUpdate = 0;
let lastCoverage = '';
let cloudLayerFailed = false; // the desktop cloud layer did not attach; draw clouds in the overlay
let updater = null; // GitHub Releases feed for installed builds
const overlays = new Map(); // display id -> BrowserWindow
const cloudWindows = new Map(); // display id -> { win, attached, boundsKey }: clouds behind desktop icons
const weather = new WeatherService();

app.setName('Panefall');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => openControlCenter());
  app.whenReady().then(start);
  // The app keeps running (overlays + menu bar) when the Control Center is closed.
  app.on('window-all-closed', () => {});
  app.on('activate', () => openControlCenter()); // Dock icon clicked
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    if (tracker) tracker.stop();
    weather.stop();
    media.stop();
    if (updater) updater.stop();
  });
}

function start() {
  settings = settingsStore.load();
  log.info(`Panefall ${app.getVersion()} starting (${isPortable ? 'portable' : app.isPackaged ? 'installed' : 'dev'})`);
  applyDockVisibility();
  // Running from source (npm start) the Dock would otherwise show Electron's icon.
  if (isMac && !app.isPackaged) app.dock.setIcon(path.join(ROOT, 'assets', 'icon.png'));
  createTray();
  syncOverlays();
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
    screen.on(event, () => {
      syncOverlays();
      refresh();
    });
  }

  onBattery = powerMonitor.isOnBatteryPower();
  powerMonitor.on('on-battery', () => {
    onBattery = true;
    refresh();
  });
  powerMonitor.on('on-ac', () => {
    onBattery = false;
    refresh();
  });
  // Pause drawing while the screen is locked or the computer sleeps.
  powerMonitor.on('resume', () => {
    systemPaused = false;
    log.info('resumed');
    weather.refresh();
    refresh();
  });
  powerMonitor.on('lock-screen', () => {
    systemPaused = true;
    log.info('screen locked');
    refresh();
  });
  powerMonitor.on('unlock-screen', () => {
    systemPaused = false;
    log.info('screen unlocked');
    refresh();
  });
  powerMonitor.on('suspend', () => {
    systemPaused = true;
    log.info('suspended');
    refresh();
  });

  tracker = new WindowTracker();
  tracker.on('status', (status) => {
    log.info(`window tracker ${status.state}${status.message ? `: ${status.message}` : ''}`);
    if (control && !control.isDestroyed()) control.webContents.send('panefall:state', fullState());
  });
  tracker.on('update', (report) => {
    trackerLastUpdate = Date.now();
    const accessibilityChanged = !lastReport || lastReport.accessibility !== report.accessibility;
    lastReport = report;
    broadcast('panefall:windows', report);
    if (settings.pauseOnKey && report.keyActive) {
      const wasPaused = isPaused();
      keyPauseUntil = Date.now() + 1500;
      scheduleAutoResume();
      if (!wasPaused) refresh();
    }
    if (accessibilityChanged) refresh();
    else {
      const cover = coverageKey();
      if (cover !== lastCoverage) refresh();
    }
  });

  weather.on('update', (data) => {
    weatherData = data;
    weatherError = null;
    log.info(`weather updated from ${data.source || 'Open-Meteo'}`);
    maybeAlert(data);
    refresh();
  });
  weather.on('error', (message) => {
    weatherError = message;
    log.warn(`weather error: ${message}`);
    refresh();
  });
  weather.configure(settings.location, settings.units);
  weather.start();

  registerIpc();
  registerShortcuts();
  startUpdater();
  refresh();

  const openedAtLogin = isMac && app.getLoginItemSettings().wasOpenedAtLogin;
  const startInTray = process.argv.includes('--tray') || process.argv.includes('--minimized');
  if (!openedAtLogin && !startInTray) openControlCenter();
  if (process.env.PANEFALL_DEBUG_DIR) startDebugSnapshots(process.env.PANEFALL_DEBUG_DIR);
}

/** GitHub Releases feed for installed builds. Portable copies and source runs cannot update. */
function startUpdater() {
  const supported = app.isPackaged && !isPortable;
  let autoUpdater = null;
  if (supported) {
    try {
      ({ autoUpdater } = require('electron-updater'));
      autoUpdater.logger = {
        info: (m) => log.info(`update: ${m}`),
        warn: (m) => log.warn(`update: ${m}`),
        error: (m) => log.error(`update: ${m}`),
        debug: () => {},
      };
    } catch (err) {
      log.warn(`updater unavailable: ${err.message}`);
      autoUpdater = null;
    }
  }
  updater = createUpdater({
    updater: autoUpdater,
    currentVersion: app.getVersion(),
    notify: (info) => {
      if (!Notification.isSupported()) return;
      new Notification({
        title: 'Panefall update ready',
        body: `Version ${info.version} is ready. Restart Panefall to install it.`,
      }).show();
    },
    onChange: () => sendState(),
    log,
  });
  updater.start();
}

/** Sends the state to the windows that show it, without redrawing the overlays. */
function sendState() {
  const state = fullState();
  if (control && !control.isDestroyed()) control.webContents.send('panefall:state', state);
  if (panel && !panel.isDestroyed()) panel.webContents.send('panefall:state', state);
}

// ---------------------------------------------------------------- state

let mousePauseUntil = 0;
let keyPauseUntil = 0;
let autoResumeTimer = null;
let mouseActivityTimer = null;
let lastActivityCursor = null;

function scheduleAutoResume() {
  if (autoResumeTimer) return;
  autoResumeTimer = setInterval(() => {
    const stillAutoPaused = (settings.pauseOnMouse && Date.now() < mousePauseUntil) ||
      (settings.pauseOnKey && Date.now() < keyPauseUntil);
    if (!stillAutoPaused) {
      clearInterval(autoResumeTimer);
      autoResumeTimer = null;
      refresh();
    }
  }, 250);
}

function updateMouseActivityTracking() {
  if (settings.pauseOnMouse && !mouseActivityTimer) {
    lastActivityCursor = screen.getCursorScreenPoint();
    mouseActivityTimer = setInterval(() => {
      const p = screen.getCursorScreenPoint();
      if (lastActivityCursor && (p.x !== lastActivityCursor.x || p.y !== lastActivityCursor.y)) {
        lastActivityCursor = p;
        const wasPaused = isPaused();
        mousePauseUntil = Date.now() + 1200;
        scheduleAutoResume();
        if (!wasPaused) refresh();
      }
    }, 100);
  } else if (!settings.pauseOnMouse && mouseActivityTimer) {
    clearInterval(mouseActivityTimer);
    mouseActivityTimer = null;
    mousePauseUntil = 0;
  }
}

const isPaused = () => settings.paused ||
  (settings.pauseOnBattery && onBattery) ||
  systemPaused ||
  (settings.pauseOnMouse && Date.now() < mousePauseUntil) ||
  (settings.pauseOnKey && Date.now() < keyPauseUntil);

/** True when Windows asks apps to reduce motion. */
function prefersReducedMotion() {
  try {
    const animations = systemPreferences.getAnimationSettings && systemPreferences.getAnimationSettings();
    return Boolean(animations && animations.prefersReducedMotion);
  } catch {
    return false;
  }
}

/** The weather to show right now: the live weather, or what the user picked. */
function scene() {
  if (settings.mode === 'live' && weatherData) {
    let { weather: kind, intensity } = weatherData.scene;
    if (kind === 'clear' && settings.dryWeather === 'seasonal') {
      kind = seasonalWeather(new Date(), weatherData.location.latitude);
      intensity = 0.3;
    }
    return { weather: kind, intensity, wind: weatherData.wind.screen, cloudWind: weatherData.wind.cloud ?? null, cloudCover: weatherData.cloudCover ?? null, live: true };
  }
  return { weather: settings.weather, intensity: settings.intensity, wind: settings.wind, cloudWind: null, cloudCover: null, live: false };
}

/** What the overlays need to draw. */
function engineSettings() {
  const s = scene();
  const lowPower = Boolean(settings.lowPower || prefersReducedMotion());
  return {
    paused: isPaused(),
    lowPower,
    weather: s.weather,
    intensity: s.intensity,
    wind: s.wind,
    size: settings.size,
    depth: settings.depth,
    speed: settings.speed,
    opacity: settings.opacity,
    collectOnWindows: settings.collectOnWindows,
    rainOnGlass: settings.rainOnGlass,
    collectOnDock: settings.collectOnDock,
    behindWindows: settings.behindWindows,
    behindTaskbar: settings.behindTaskbar,
    clouds: settings.clouds,
    cloudAmount: settings.cloudAmount,
    cloudSpeed: settings.cloudSpeed,
    cloudWind: s.cloudWind,
    cloudCover: s.cloudCover,
    sunMoon: settings.sunMoon,
    location: settings.location,
    plow: settings.plow,
    lightning: settings.lightning,
    umbrella: settings.umbrella,
    mouseWind: settings.mouseWind,
    santa: settings.santa,
    icicles: settings.icicles,
    ornaments: settings.ornaments,
    frost: settings.frost,
    rainbow: settings.rainbow,
    keepGroundSnow: settings.keepGroundSnow,
    fps: lowPower ? 30 : settings.fps,
  };
}

/** The exe and arguments to start Panefall at login with, or null if there is none. */
function loginItemOptions() {
  if (isPortable) return null; // a portable copy can move; do not add a startup entry
  if (app.isPackaged) return { path: process.execPath, args: ['--tray'] };
  const launcher = path.join(__dirname, '..', '..', 'Panefall.exe');
  return require('fs').existsSync(launcher) ? { path: launcher, args: ['--tray'] } : null;
}

/** Everything the Control Center shows. */
function fullState() {
  const login = loginItemOptions();
  let openAtLogin = false;
  if (login) {
    try {
      openAtLogin = app.getLoginItemSettings(login).openAtLogin;
    } catch {
      openAtLogin = false;
    }
  }
  const trackerInfo = (tracker && tracker.status) || {};
  return {
    settings,
    scene: scene(),
    paused: isPaused(),
    onBattery,
    weather: weatherData,
    weatherError,
    accessibility: isMac ? systemPreferences.isTrustedAccessibilityClient(false) : true,
    openAtLogin,
    canOpenAtLogin: app.isPackaged && !isPortable,
    shortcuts: shortcutStatus,
    nowPlaying: nowPlayingInfo,
    panelCollapsed,
    playMode,
    platform: process.platform,
    version: app.getVersion(),
    reducedMotion: prefersReducedMotion(),
    update: updater ? updater.state() : { supported: false, status: 'unsupported', currentVersion: app.getVersion() },
    diagnostics: {
      portable: isPortable,
      logFile: log.file(),
      tracker: {
        state: trackerInfo.state || (tracker ? (isMac ? 'running' : 'starting') : 'starting'),
        binary: trackerInfo.binary || '',
        message: trackerInfo.message || '',
        lastUpdateAt: trackerLastUpdate || null,
      },
      weather: {
        source: weatherData ? weatherData.source || 'Open-Meteo' : null,
        updatedAt: weatherData ? weatherData.fetchedAt : null,
      },
    },
  };
}

/** Sound plays from one overlay only: the one on the main display. */
function sendSound() {
  const primary = screen.getPrimaryDisplay();
  const playing = settings.soundOn && !isPaused() && !overlayCovered(primary);
  for (const [id, win] of overlays) {
    if (win.isDestroyed()) continue;
    win.webContents.send('panefall:sound', {
      on: playing && id === primary.id,
      master: settings.soundMaster,
      rain: settings.soundRain,
      wind: settings.soundWind,
      fire: settings.soundFire,
      thunder: settings.soundThunder,
      match: settings.soundMatch,
    });
  }
}

/** Pushes the current state everywhere: overlays, tracker, Control Center, menu bar. */
function refresh() {
  const baseEngine = engineSettings();
  // Mouse and key pauses only hide the overlay; the window tracker must keep running
  // so it can still report activity and current windows.
  const hardPaused = settings.paused || (settings.pauseOnBattery && onBattery) || systemPaused;
  const displays = new Map(screen.getAllDisplays().map((d) => [d.id, d]));
  if (tracker) {
    if (hardPaused) tracker.stop();
    else tracker.start();
  }
  syncCloudWindows(displays, hardPaused);
  for (const [id, win] of overlays) {
    if (win.isDestroyed() || win.webContents.isLoading()) continue;
    const display = displays.get(id);
    const covered = display ? overlayCovered(display) : false;
    // When the cloud layer sits behind the desktop icons, the overlay does not draw clouds.
    const engine = { ...baseEngine, paused: baseEngine.paused || covered, clouds: baseEngine.clouds && !cloudAttached(id) };
    if (engine.paused) win.hide();
    else if (!win.isVisible()) win.showInactive();
    win.webContents.send('panefall:settings', engine);
  }
  for (const [id, entry] of cloudWindows) {
    const win = entry.win;
    if (win.isDestroyed() || win.webContents.isLoading()) continue;
    const display = displays.get(id);
    const covered = display ? overlayCovered(display) : false;
    const engine = { ...baseEngine, paused: baseEngine.paused || covered, cloudLayerOnly: true };
    if (engine.paused || !entry.attached) win.hide();
    else if (!win.isVisible()) {
      win.showInactive();
      // Showing the window makes Electron re-apply its saved bounds as child coordinates, which
      // shifts the window by the desktop layer's origin (the left edge of the wallpapers).
      // Put the child window back on its display until the next show.
      if (display && tracker) void tracker.attachCloud(nativeHandle(win), displayBounds(display));
    }
    win.webContents.send('panefall:settings', engine);
  }
  lastCoverage = coverageKey();
  sendState();
  sendSound();
  updatePointerTracking();
  updateMouseActivityTracking();
  updateTray();
}

/** The umbrella cursor: tell the overlays where the mouse is (about 30 times a second). */
function updatePointerTracking() {
  const on = (settings.umbrella || settings.mouseWind) && !isPaused();
  if (on && !pointerTimer) {
    pointerTimer = setInterval(() => {
      const p = screen.getCursorScreenPoint();
      if (lastPointer && p.x === lastPointer.x && p.y === lastPointer.y) return;
      lastPointer = p;
      broadcast('panefall:pointer', p);
    }, 33);
  } else if (!on && pointerTimer) {
    clearInterval(pointerTimer);
    pointerTimer = null;
    lastPointer = null;
    broadcast('panefall:pointer', null);
  }
}

function update(patch) {
  const clean = settingsStore.sanitize(patch);
  if (!Object.keys(clean).length) return;
  const prev = settings;
  settings = { ...settings, ...clean };
  settingsStore.save(settings);

  if (settings.overFullscreen !== prev.overFullscreen) for (const win of overlays.values()) setFullscreenVisibility(win);
  if (settings.clouds !== prev.clouds || settings.cloudsBehindIcons !== prev.cloudsBehindIcons) cloudLayerFailed = false;
  if (settings.showInDock !== prev.showInDock) applyDockVisibility();
  if (settings.shortcuts !== prev.shortcuts) registerShortcuts();
  if (prev.quickPanel && !settings.quickPanel) {
    hidePanel();
    hideEdgeTab();
  }
  if (settings.location !== prev.location || settings.units !== prev.units) {
    weatherData = null;
    weatherError = null;
    weather.configure(settings.location, settings.units);
  } else if (settings.mode === 'live' && prev.mode !== 'live' && settings.location) {
    weather.refresh();
  }
  refresh();
}

// ---------------------------------------------------------------- commands

const COMMANDS = {
  togglePause: () => update({ paused: !settings.paused }),
  nextWeather: () => {
    const next = CYCLE[(CYCLE.indexOf(settings.weather) + 1) % CYCLE.length];
    update({ mode: 'manual', weather: next, paused: false });
  },
  sweep: () => broadcast('panefall:command', 'clear'),
  plow: () => broadcast('panefall:command', 'plow'),
  // Toys. 'pointer' = right where the mouse is; otherwise somewhere sensible on that display.
  snowman: (where) => toDisplayUnderPointer('snowman', where === 'pointer'),
  snowball: (where) => toDisplayUnderPointer('snowball', where === 'pointer'),
  gust: () => broadcast('panefall:command', { name: 'gust' }),
  thunder: () => broadcast('panefall:command', { name: 'thunder' }),
  togglePanel: () => togglePanel(),
  play: () => setPlayMode(!playMode),
  hidePanel: () => {
    hidePanel();
    hideEdgeTab();
  },
  collapsePanel: () => showEdgeTab(),
  // A wallpaper painted by the Control Center arrives as a JPEG data URL; save it and set it.
  setWallpaper: (arg) => {
    const fs = require('fs');
    if (!arg || !/^[a-z-]+$/.test(arg.id) || typeof arg.data !== 'string' || !arg.data.startsWith('data:image/jpeg;base64,')) return;
    const dir = path.join(app.getPath('userData'), 'wallpapers');
    fs.mkdirSync(dir, { recursive: true });
    for (const old of fs.readdirSync(dir)) fs.rmSync(path.join(dir, old), { force: true });
    const file = path.join(dir, `${arg.id}-${Date.now()}.jpg`); // a new name, so macOS doesn't reuse a cached picture
    fs.writeFileSync(file, Buffer.from(arg.data.slice('data:image/jpeg;base64,'.length), 'base64'));
    if (tracker) tracker.setWallpaper(file);
  },
  expandPanel: () => showPanel(),
  media: async (action) => {
    const current = nowPlayingInfo;
    if (action === 'show' || (current && (current.kind === 'player' || current.kind === 'win'))) {
      await media.control(action, current); // Music / Spotify / Windows session directly, or jump to the browser tab
    } else if (settings.mediaKeys && tracker) {
      // Browser music: press the system media keys, which Brave, Chrome and Safari obey.
      // The Accessibility permission check is only needed on macOS.
      if (!isMac || systemPreferences.isTrustedAccessibilityClient(false)) tracker.pressMediaKey(action);
      else requestAccessibility();
    }
    pollNowPlaying();
  },
  enableMediaKeys: () => {
    update({ mediaKeys: true });
    if (isMac && !systemPreferences.isTrustedAccessibilityClient(false)) requestAccessibility();
  },
  refreshWeather: () => weather.refresh(),
  restartTracker: () => {
    cloudLayerFailed = false;
    if (tracker) tracker.restart();
    log.info('window tracker restarted');
    refresh();
  },
  resetSettings: () => {
    settings = { ...settingsStore.DEFAULTS };
    settingsStore.save(settings);
    weatherData = null;
    weatherError = null;
    weather.configure(settings.location, settings.units);
    for (const win of overlays.values()) setFullscreenVisibility(win);
    applyDockVisibility();
    registerShortcuts();
    refresh();
    log.info('settings reset to defaults');
  },
  openLogFolder: () => {
    const fs = require('fs');
    const file = log.file();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    shell.openPath(path.dirname(file));
  },
  requestAccessibility: () => requestAccessibility(),
  checkUpdate: () => {
    if (updater) updater.check();
  },
  installUpdate: () => {
    if (updater) updater.install();
  },
  openAtLogin: (on) => {
    const login = loginItemOptions();
    if (!login) return;
    app.setLoginItemSettings({ openAtLogin: Boolean(on), ...login });
    refresh();
  },
  openControlCenter: () => openControlCenter(),
  quit: () => app.quit(),
};

const SHORTCUTS = [
  { accelerator: 'Control+Alt+S', label: 'Open the Quick Panel', command: 'togglePanel' },
  { accelerator: 'Control+Alt+H', label: 'Play with the weather (Esc to stop)', command: 'play' },
  { accelerator: 'Control+Alt+M', label: 'Build a snowman under the pointer', command: 'snowman', arg: 'pointer' },
  { accelerator: 'Control+Alt+B', label: 'Throw a snowball at the window under the pointer', command: 'snowball', arg: 'pointer' },
  { accelerator: 'Control+Alt+W', label: 'Pause or resume the weather', command: 'togglePause' },
  { accelerator: 'Control+Alt+N', label: 'Switch to the next weather', command: 'nextWeather' },
  { accelerator: 'Control+Alt+K', label: 'Sweep everything away', command: 'sweep' },
  { accelerator: 'Control+Alt+P', label: 'Send the snowplow', command: 'plow' },
  { accelerator: 'Control+Alt+O', label: 'Open the Control Center', command: 'openControlCenter' },
];

// Play mode: for a little while the weather takes the mouse. Drag to sweep it, flick to throw
// snowballs, double-click for a snowman. Esc (or 90 seconds) gives the mouse back to your apps.
let playMode = false;
let playTimer = null;

function setPlayMode(on) {
  if (on === playMode) return;
  playMode = on;
  for (const win of overlays.values()) if (!win.isDestroyed()) win.setIgnoreMouseEvents(!on, { forward: true });
  broadcast('panefall:play', on);
  clearTimeout(playTimer);
  if (on) {
    hidePanel();
    try {
      globalShortcut.register('Escape', () => setPlayMode(false));
    } catch {
      // Esc is taken; the timer and the panel button still end it
    }
    playTimer = setTimeout(() => setPlayMode(false), 90_000);
  } else if (globalShortcut.isRegistered('Escape')) {
    globalShortcut.unregister('Escape');
  }
  refresh();
}

function toDisplayUnderPointer(name, atPointer) {
  const at = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(at);
  broadcast('panefall:command', { name, displayId: display.id, at: atPointer ? at : null });
}

function registerShortcuts() {
  globalShortcut.unregisterAll();
  shortcutStatus = SHORTCUTS.map(({ accelerator, label, command, arg }) => {
    let registered = false;
    if (settings.shortcuts) {
      try {
        registered = globalShortcut.register(accelerator, () => COMMANDS[command](arg));
      } catch {
        registered = false;
      }
    }
    return { accelerator, label, registered, enabled: settings.shortcuts };
  });
}

function registerIpc() {
  // Only the Control Center and the Quick Panel may change settings or run commands.
  const isUi = (win, event) => Boolean(win && !win.isDestroyed() && event.sender === win.webContents);
  const fromControl = (event) => isUi(control, event) || isUi(panel, event);

  ipcMain.handle('panefall:getState', (event) => (fromControl(event) ? fullState() : null));
  ipcMain.handle('panefall:update', (event, patch) => {
    if (fromControl(event)) update(patch);
    return fullState();
  });
  ipcMain.handle('panefall:command', (event, name, arg) => {
    if (!fromControl(event) || !Object.prototype.hasOwnProperty.call(COMMANDS, name)) return false;
    COMMANDS[name](arg);
    return true;
  });
  ipcMain.handle('panefall:searchPlaces', async (event, query) => {
    if (!fromControl(event)) return { places: [] };
    try {
      return { places: await searchPlaces(query) };
    } catch (err) {
      return { places: [], error: err.message };
    }
  });
  ipcMain.handle('panefall:locate', async (event) => {
    if (!fromControl(event)) return { error: 'Not allowed' };
    try {
      return { place: await locateByIp() };
    } catch (err) {
      return { error: err.message };
    }
  });
}

function requestAccessibility() {
  if (!isMac) return;
  // Shows the system prompt that leads to System Settings > Privacy & Security > Accessibility.
  systemPreferences.isTrustedAccessibilityClient(true);
  clearInterval(accessibilityPoll);
  let tries = 0;
  accessibilityPoll = setInterval(() => {
    if (systemPreferences.isTrustedAccessibilityClient(false)) {
      clearInterval(accessibilityPoll);
      update({ collectOnDock: true });
      if (tracker) tracker.restart();
      refresh();
    } else if (++tries > 90) {
      clearInterval(accessibilityPoll);
    }
  }, 2000);
}

/** A notification shortly before rain or snow starts at the chosen place. */
function maybeAlert(data) {
  if (!settings.precipitationAlerts || !Notification.isSupported()) return;
  if (data.scene.weather !== 'clear') return; // it is already raining or snowing
  if (Date.now() - lastAlertAt < 3 * 60 * 60 * 1000) return;
  const soon = data.hourly.slice(0, 2).find((h) => h.weather !== 'clear' && (h.precipitationProbability ?? 0) >= 60);
  if (!soon) return;
  lastAlertAt = Date.now();
  const what = soon.weather === 'snow' ? 'Snow' : soon.weather === 'storm' ? 'A thunderstorm' : 'Rain';
  new Notification({
    title: `${what} on the way`,
    body: `${soon.precipitationProbability}% chance in the next hour or two in ${data.location.name}.`,
  }).show();
}

// ---------------------------------------------------------------- windows

function applyDockVisibility() {
  if (!isMac) return;
  if (settings.showInDock) app.dock.show();
  else app.dock.hide();
}

let isQuitting = false;
app.on('before-quit', () => {
  isQuitting = true;
});

function openControlCenter() {
  if (!app.isReady()) return;
  if (control && !control.isDestroyed()) {
    if (control.isMinimized()) control.restore();
    control.show();
    control.focus();
    try {
      control.setAlwaysOnTop(true);
      control.setAlwaysOnTop(false);
    } catch {}
    return;
  }
  control = new BrowserWindow({
    width: 820,
    height: 780,
    minWidth: 680,
    minHeight: 560,
    title: 'Panefall',
    show: false,
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    vibrancy: isMac ? 'under-window' : undefined,
    visualEffectState: isMac ? 'active' : undefined,
    backgroundColor: isMac ? '#00000000' : uiBackground(),
    webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true },
  });
  control.loadFile(path.join(__dirname, '..', 'control', 'index.html'));
  control.once('ready-to-show', () => {
    control.show();
    control.focus();
  });
  control.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      control.hide();
    }
  });
  control.on('closed', () => {
    control = null;
  });
  // Links (e.g. the Open-Meteo credit) open in the browser; the window never navigates away.
  control.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  control.webContents.on('will-navigate', (event) => event.preventDefault());
  control.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape' && control && !control.isDestroyed()) control.hide();
  });
  logPageProblems(control, 'control');
}

// ---------------------------------------------------------------- Quick Panel

/** A slim panel at the right edge of the screen: weather, toys, sounds and music. */
function togglePanel() {
  if (!settings.quickPanel) return openControlCenter(); // the side panel is switched off in Settings
  if (panelCollapsed) return showPanel(); // slide back out from the edge tab
  if (panel && !panel.isDestroyed() && panel.isVisible()) return hidePanel();
  // A click on the menu-bar icon blurs (and so hides) the panel first; don't reopen it.
  if (Date.now() - panelHiddenAt < 250) return undefined;
  return showPanel();
}

function showPanel() {
  if (!app.isReady()) return;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area = display.workArea;
  // A compact card floating at the right edge, centred vertically (with room above it for
  // snow to settle on it).
  const width = 304;
  const height = Math.min(596, area.height - 60);
  const bounds = {
    x: area.x + area.width - width - 14,
    y: Math.round(area.y + Math.max(36, (area.height - height) / 2)),
    width,
    height,
  };
  if (!panel || panel.isDestroyed()) {
    panel = new BrowserWindow({
      ...bounds,
      show: false,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      vibrancy: isMac ? 'popover' : undefined,
      visualEffectState: isMac ? 'active' : undefined,
      backgroundColor: isMac ? '#00000000' : uiBackground(),
      webPreferences: { preload: PRELOAD, contextIsolation: true, sandbox: true },
    });
    panel.setAlwaysOnTop(true, 'floating');
    panel.loadFile(path.join(__dirname, '..', 'panel', 'index.html'));
    // It tucks itself away when you click elsewhere (except while debugging, so it can be captured).
    panel.on('blur', () => {
      if (!process.env.PANEFALL_DEBUG_DIR && !panelCollapsed) hidePanel();
    });
    panel.on('closed', () => {
      panel = null;
    });
    panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    panel.webContents.on('will-navigate', (event) => event.preventDefault());
    panel.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape' && !panelCollapsed) hidePanel();
    });
    logPageProblems(panel, 'panel');
    panel.once('ready-to-show', () => revealPanel());
  } else {
    revealPanel();
  }
  panel.setBounds(bounds);
}

// Tucked away with its › arrow, the panel shrinks into a little ‹ tab at the screen edge;
// clicking the tab slides it back out. (It stays put when you click elsewhere.)
let panelCollapsed = false;

function showEdgeTab() {
  if (!panel || panel.isDestroyed()) return;
  const area = screen.getDisplayMatching(panel.getBounds()).workArea;
  panelCollapsed = true;
  panel.setBounds({ x: area.x + area.width - 30, y: Math.round(area.y + area.height / 2 - 44), width: 30, height: 88 });
  if (!panel.isVisible()) panel.showInactive();
  panel.webContents.send('panefall:state', fullState());
  stopMediaPolling();
}

function hideEdgeTab() {
  panelCollapsed = false;
}

function revealPanel() {
  hideEdgeTab();
  panel.show();
  panel.focus();
  panel.webContents.send('panefall:panel-shown');
  panel.webContents.send('panefall:state', fullState());
  startMediaPolling();
}

function hidePanel() {
  panelCollapsed = false;
  if (!panel || panel.isDestroyed() || !panel.isVisible()) return;
  panel.hide();
  panelHiddenAt = Date.now();
  stopMediaPolling();
}

function startMediaPolling() {
  stopMediaPolling();
  if (!settings.nowPlaying) return;
  pollNowPlaying();
  mediaTimer = setInterval(pollNowPlaying, 2000);
}

function stopMediaPolling() {
  clearInterval(mediaTimer);
  mediaTimer = null;
  media.stop();
}

async function pollNowPlaying() {
  if (mediaPolling || !settings.nowPlaying) return;
  mediaPolling = true;
  try {
    const info = await media.nowPlaying();
    if (JSON.stringify(info) === JSON.stringify(nowPlayingInfo)) return;
    nowPlayingInfo = info;
    if (panel && !panel.isDestroyed()) panel.webContents.send('panefall:state', fullState());
  } finally {
    mediaPolling = false;
  }
}

function syncOverlays() {
  const displays = screen.getAllDisplays();
  const ids = new Set(displays.map((d) => d.id));
  for (const [id, win] of overlays) {
    if (!ids.has(id)) {
      win.destroy();
      overlays.delete(id);
    }
  }
  for (const display of displays) {
    const win = overlays.get(display.id);
    if (!win) {
      overlays.set(display.id, createOverlay(display));
    } else {
      win.setBounds(displayBounds(display));
      sendDisplay(win, display);
    }
  }
}

/** Display bounds in DIP. Some Windows scale setups report bounds smaller than workArea;
 *  in that case the bounds lost one scale factor, so put it back. */
function displayBounds(display) {
  const b = display.bounds;
  const w = display.workArea;
  const s = display.scaleFactor || 1;
  if (s > 1 && (b.width < w.width - 1 || b.height < w.height - 1)) {
    return {
      x: Math.round(b.x * s),
      y: Math.round(b.y * s),
      width: Math.round(b.width * s),
      height: Math.round(b.height * s),
    };
  }
  return { x: b.x, y: b.y, width: b.width, height: b.height };
}

function displayCovered(display) {
  if (!lastReport || !Array.isArray(lastReport.windows)) return false;
  const b = displayBounds(display);
  return lastReport.windows.some(
    (w) => w.x <= b.x + 2 && w.y <= b.y + 2 && w.x + w.w >= b.x + b.width - 2 && w.y + w.h >= b.y + b.height - 2,
  );
}

function overlayCovered(display) {
  return !settings.overFullscreen && displayCovered(display);
}

function coverageKey() {
  return screen.getAllDisplays().map((d) => `${d.id}:${overlayCovered(d) ? 1 : 0}`).join(',');
}

function createOverlay(display) {
  const win = new BrowserWindow({
    ...displayBounds(display),
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    enableLargerThanScreen: true,
    roundedCorners: false,
    type: isMac ? 'desktop' : 'toolbar',
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required', // ambient sound starts without a click
    },
  });
  win.setIgnoreMouseEvents(true, { forward: true });
  win.setAlwaysOnTop(true, 'screen-saver');
  setFullscreenVisibility(win);
  win.setBounds(displayBounds(display)); // cover the whole display, menu bar included

  let overlayHwnd = null;
  const registerHwnd = () => {
    if (!isMac && tracker) {
      try {
        overlayHwnd = nativeHandle(win);
        tracker.registerOverlay(overlayHwnd);
      } catch {}
    }
  };
  registerHwnd();
  win.on('closed', () => {
    if (!isMac && tracker && overlayHwnd) tracker.unregisterOverlay(overlayHwnd);
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  logPageProblems(win, `overlay ${display.id}`);
  win.webContents.on('did-finish-load', () => {
    registerHwnd();
    sendDisplay(win, display);
    const engine = { ...engineSettings(), paused: isPaused() || overlayCovered(display) };
    win.webContents.send('panefall:settings', engine);
    if (lastReport) win.webContents.send('panefall:windows', lastReport);
    sendSound();
    if (!engine.paused) win.showInactive();
  });
  return win;
}

function nativeHandle(win) {
  const h = win.getNativeWindowHandle();
  return h.length === 8 ? h.readBigInt64LE(0).toString() : h.readInt32LE(0).toString();
}

/** Windows: clouds can live in a desktop-layer window behind the icons and open windows. */
function useDesktopClouds() {
  return !isMac && settings.clouds && settings.cloudsBehindIcons && !cloudLayerFailed;
}

function cloudAttached(displayId) {
  const entry = cloudWindows.get(displayId);
  return Boolean(entry && entry.attached);
}

function cloudBoundsKey(display) {
  const b = displayBounds(display);
  return `${b.x},${b.y},${b.width},${b.height}`;
}

function destroyCloudWindow(displayId) {
  const entry = cloudWindows.get(displayId);
  if (!entry) return;
  cloudWindows.delete(displayId);
  if (!entry.win.isDestroyed()) entry.win.destroy();
}

/** Keeps one desktop cloud window per display, or removes them when clouds are off or paused. */
function syncCloudWindows(displays, hardPaused) {
  const wanted = useDesktopClouds() && !hardPaused ? displays : null;
  for (const [id, entry] of [...cloudWindows]) {
    const display = wanted ? wanted.get(id) : null;
    if (!display || cloudBoundsKey(display) !== entry.boundsKey) destroyCloudWindow(id);
  }
  if (!wanted) return;
  for (const display of displays.values()) {
    if (!cloudWindows.has(display.id)) createCloudWindow(display);
  }
}

function createCloudWindow(display) {
  const win = new BrowserWindow({
    ...displayBounds(display),
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    roundedCorners: false,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  win.setIgnoreMouseEvents(true);
  const entry = { win, attached: false, boundsKey: cloudBoundsKey(display) };
  cloudWindows.set(display.id, entry);
  win.on('closed', () => {
    if (cloudWindows.get(display.id) === entry) cloudWindows.delete(display.id);
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'), { hash: 'clouds' });
  logPageProblems(win, `cloud layer ${display.id}`);
  win.webContents.on('did-finish-load', async () => {
    if (win.isDestroyed() || !tracker) return;
    sendDisplay(win, display);
    let attached = false;
    try {
      attached = await tracker.attachCloud(nativeHandle(win), displayBounds(display));
    } catch {}
    if (win.isDestroyed() || cloudWindows.get(display.id) !== entry) return;
    if (!attached) {
      log.warn('cloud layer could not attach to the desktop; drawing clouds in the overlay instead');
      cloudLayerFailed = true;
      destroyCloudWindow(display.id);
      refresh();
      return;
    }
    entry.attached = true;
    refresh();
  });
}

function setFullscreenVisibility(win) {
  if (isMac) {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: settings.overFullscreen, skipTransformProcessType: true });
  } else {
    try {
      win.setVisibleOnAllWorkspaces(true);
    } catch {}
  }
}

function desktopBounds() {
  const all = screen.getAllDisplays();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const d of all) {
    const b = displayBounds(d);
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.width);
    maxY = Math.max(maxY, b.y + b.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function sendDisplay(win, display) {
  win.webContents.send('panefall:display', {
    id: display.id,
    bounds: displayBounds(display),
    scaleFactor: display.scaleFactor,
    desktop: desktopBounds(),
  });
}

function broadcast(channel, payload) {
  for (const win of overlays.values()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

function logPageProblems(win, name) {
  win.webContents.on('console-message', ({ level, message }) => {
    if (level === 'warning' || level === 'error') console.log(`[${name}] ${level}: ${message}`);
  });
}

// ---------------------------------------------------------------- menu bar

let trayMenu = null;

function createTray() {
  const iconPath = path.join(ROOT, 'assets', isMac ? 'trayTemplate.png' : 'icon.ico');
  tray = new Tray(nativeImage.createFromPath(iconPath));
  tray.setToolTip('Panefall');
  // macOS: click toggles the Quick Panel (or opens the menu when Quick Panel is off).
  // Windows: click opens the Control Center; right-click uses the attached context menu.
  tray.on('click', () => {
    if (isMac) {
      if (settings.quickPanel) togglePanel();
      else if (trayMenu) tray.popUpContextMenu(trayMenu);
    } else {
      openControlCenter();
    }
  });
  tray.on('double-click', () => {
    if (!isMac) openControlCenter();
  });
  tray.on('right-click', () => {
    if (isMac && trayMenu) tray.popUpContextMenu(trayMenu);
  });
  updateTray();
}

const formatTemperature = (t) => `${Math.round(t)}°`;

function updateTray() {
  if (!tray) return;
  if (isMac && typeof tray.setTitle === 'function') {
    tray.setTitle(settings.menuBarTemperature && weatherData ? ` ${formatTemperature(weatherData.temperature)}` : '');
  }
  const accel = (key) => (settings.shortcuts ? key : undefined);
  const place = weatherData
    ? `${weatherData.location.name}: ${formatTemperature(weatherData.temperature)}, ${weatherData.description}`
    : settings.location
      ? `${settings.location.name}: loading weather…`
      : 'Live weather: choose a place in the Control Center';
  const pick = (kind) => ({
    label: LABELS[kind],
    type: 'radio',
    checked: settings.mode === 'manual' && settings.weather === kind,
    click: () => update({ mode: 'manual', weather: kind, paused: false }),
  });

  trayMenu = Menu.buildFromTemplate([
      { label: 'Open Quick Panel', accelerator: accel('Control+Alt+S'), click: () => showPanel() },
      { label: 'Open Control Center…', accelerator: accel('Control+Alt+O'), click: () => openControlCenter() },
      { type: 'separator' },
      { label: 'Build a Snowman', click: () => COMMANDS.snowman() },
      { label: 'Throw a Snowball', click: () => COMMANDS.snowball() },
      { type: 'separator' },
      { label: place, enabled: false },
      {
        label: 'Live Weather',
        type: 'radio',
        checked: settings.mode === 'live',
        enabled: Boolean(settings.location),
        click: () => update({ mode: 'live', paused: false }),
      },
      ...['snow', 'rain', 'storm', 'leaves', 'blossoms', 'clear'].map(pick),
      { type: 'separator' },
      { label: settings.paused ? 'Resume' : 'Pause', accelerator: accel('Control+Alt+W'), click: COMMANDS.togglePause },
      { label: 'Sweep Everything Away', accelerator: accel('Control+Alt+K'), click: COMMANDS.sweep },
      { label: 'Send the Snowplow', accelerator: accel('Control+Alt+P'), click: COMMANDS.plow },
      { type: 'separator' },
      {
        label: 'Check for Updates…',
        enabled: Boolean(updater && updater.state().supported),
        click: COMMANDS.checkUpdate,
      },
      { type: 'separator' },
      { label: 'Quit Panefall', role: 'quit' },
  ]);

  if (!isMac && tray) {
    tray.setContextMenu(trayMenu);
  }
}

// ---------------------------------------------------------------- debugging

// `PANEFALL_DEBUG_DIR=/some/dir npm start` saves an image of every overlay (plus the engine's
// state) and of the Control Center there every 10 seconds.
function startDebugSnapshots(dir) {
  const fs = require('fs');
  fs.mkdirSync(dir, { recursive: true });
  const stats = `(() => {
    const e = window.panefallEngine;
    return JSON.stringify({
      size: [e.width, e.height, e.dpr], origin: e.origin, settings: e.settings,
      particles: e.particles.length, beads: e.beads.length, pointer: e.pointer, snowmen: e.snowmen.length,
      splats: e.beads.filter((b) => b.splat).length,
      windowsReported: e.report ? e.report.windows.length : null,
      surfaces: [...e.surfaces.values()].map((s) => ({ key: s.key, x: s.x, y: s.y, w: s.w,
        visibleCols: s.vis.reduce((a, b) => a + b, 0), cols: s.n, snow: Math.round(s.h.reduce((a, b) => a + b, 0)), items: s.items.length })),
    });
  })()`;
  // Exercise the Quick Panel and the toys once, so they show up in the snapshots.
  setTimeout(() => {
    showPanel();
    COMMANDS.snowman();
    COMMANDS.snowball();
  }, 4000);
  setTimeout(() => COMMANDS.collapsePanel(), 13000); // then tuck it away to its edge tab
  setInterval(async () => {
    const targets = [...overlays].map(([id, win]) => [`overlay-${id}`, win]);
    if (control && !control.isDestroyed()) targets.push(['control', control]);
    if (panel && !panel.isDestroyed() && panel.isVisible()) targets.push(['panel', panel]);
    for (const [name, win] of targets) {
      if (win.isDestroyed()) continue;
      try {
        const image = await win.webContents.capturePage();
        fs.writeFileSync(path.join(dir, `${name}.png`), image.toPNG());
        if (name.startsWith('overlay')) fs.writeFileSync(path.join(dir, `${name}.json`), await win.webContents.executeJavaScript(stats));
      } catch (err) {
        console.error('[panefall] debug snapshot failed:', err.message);
      }
    }
  }, 10_000);
}

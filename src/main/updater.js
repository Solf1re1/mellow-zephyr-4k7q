// Checks GitHub Releases for a newer installed build and installs it on restart.
// Only installed builds can update themselves: the portable Windows copy and running from
// source have no feed and no installer to swap in.
const CHECK_INTERVAL = 6 * 60 * 60 * 1000;
const FIRST_CHECK_DELAY = 10 * 1000;

/**
 * Wraps electron-updater's autoUpdater.
 * `updater` is the autoUpdater (or null when updates are off), `onChange` runs when the
 * visible state changes, `notify` runs when a download finishes, and `schedule` turns the
 * automatic checks on. `state()` always returns a plain, serializable snapshot.
 */
function createUpdater({
  updater = null,
  currentVersion = null,
  notify = () => {},
  onChange = () => {},
  log = null,
  schedule = true,
  firstDelay = FIRST_CHECK_DELAY,
  interval = CHECK_INTERVAL,
} = {}) {
  const supported = Boolean(updater);
  let status = supported ? 'idle' : 'unsupported';
  let version = null;
  let percent = 0;
  let error = null;
  let checkedAt = null;
  let timer = null;
  let started = false;

  const snapshot = () => ({
    supported,
    status,
    currentVersion,
    version,
    percent,
    error,
    checkedAt,
  });

  function setStatus(next, patch = {}) {
    status = next;
    if ('version' in patch) version = patch.version;
    if ('percent' in patch) percent = patch.percent;
    if ('error' in patch) error = patch.error;
    if ('checkedAt' in patch) checkedAt = patch.checkedAt;
    onChange(snapshot());
  }

  function onChecking() {
    setStatus('checking', { error: null });
  }

  function onAvailable(info) {
    const next = info && info.version ? info.version : null;
    if (log) log.info(`update ${next || '?'} available; downloading`);
    setStatus('downloading', { version: next, percent: 0, error: null });
  }

  function onNotAvailable() {
    if (log) log.info('update: already up to date');
    setStatus('current', { version: null, percent: 0, error: null, checkedAt: Date.now() });
  }

  function onProgress(progress) {
    const p = Math.max(0, Math.min(100, Math.round((progress && progress.percent) || 0)));
    if (status !== 'downloading' || p !== percent) setStatus('downloading', { percent: p });
  }

  function onDownloaded(info) {
    const next = info && info.version ? info.version : version;
    if (log) log.info(`update ${next || '?'} downloaded; it will install on restart`);
    setStatus('ready', { version: next, percent: 100, error: null, checkedAt: Date.now() });
    notify(snapshot());
  }

  function onError(err) {
    const message = err && err.message ? err.message : String(err);
    if (log) log.warn(`update error: ${message}`);
    setStatus('error', { error: message, checkedAt: Date.now() });
  }

  if (supported) {
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    updater.on('checking-for-update', onChecking);
    updater.on('update-available', onAvailable);
    updater.on('update-not-available', onNotAvailable);
    updater.on('download-progress', onProgress);
    updater.on('update-downloaded', onDownloaded);
    updater.on('error', onError);
  }

  async function check() {
    if (!supported) return snapshot();
    if (status === 'checking' || status === 'downloading' || status === 'ready') return snapshot();
    setStatus('checking', { error: null });
    try {
      await updater.checkForUpdates();
    } catch (err) {
      onError(err);
    }
    return snapshot();
  }

  function install() {
    if (!supported || status !== 'ready') return false;
    if (log) log.info('update: restarting to install');
    updater.quitAndInstall(true, true);
    return true;
  }

  function start() {
    if (!supported || started || !schedule) return;
    started = true;
    timer = setTimeout(() => {
      check();
      timer = setInterval(check, interval);
      if (timer.unref) timer.unref();
    }, firstDelay);
    if (timer.unref) timer.unref();
  }

  function stop() {
    clearTimeout(timer);
    clearInterval(timer);
    timer = null;
    started = false;
  }

  return { check, install, start, stop, state: snapshot };
}

module.exports = { createUpdater, CHECK_INTERVAL, FIRST_DELAY: FIRST_CHECK_DELAY };

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { createUpdater } = require('../src/main/updater');

function fakeUpdater() {
  const u = new EventEmitter();
  u.checks = 0;
  u.checkForUpdates = async () => {
    u.checks += 1;
    u.emit('checking-for-update');
  };
  u.quitAndInstall = (...args) => {
    u.installArgs = args;
  };
  return u;
}

test('unsupported copies stay idle and cannot install', async () => {
  const up = createUpdater({ currentVersion: '0.2.0' });
  assert.equal(up.state().supported, false);
  assert.equal(up.state().status, 'unsupported');
  assert.equal((await up.check()).status, 'unsupported');
  assert.equal(up.install(), false);
});

test('follows a check through download to ready and install', async () => {
  const fake = fakeUpdater();
  const changes = [];
  let notified = null;
  const up = createUpdater({
    updater: fake,
    currentVersion: '0.2.0',
    onChange: (s) => changes.push(s.status),
    notify: (s) => {
      notified = s;
    },
  });

  await up.check();
  assert.equal(fake.checks, 1);
  assert.equal(fake.autoDownload, true);
  assert.equal(fake.autoInstallOnAppQuit, true);
  assert.equal(up.state().status, 'checking');

  fake.emit('update-available', { version: '0.2.1' });
  assert.equal(up.state().status, 'downloading');
  assert.equal(up.state().version, '0.2.1');

  fake.emit('download-progress', { percent: 42.6 });
  assert.equal(up.state().percent, 43);
  assert.equal(up.install(), false, 'cannot install before the download finishes');

  fake.emit('update-downloaded', { version: '0.2.1' });
  assert.equal(up.state().status, 'ready');
  assert.equal(up.state().percent, 100);
  assert.equal(notified.version, '0.2.1');

  assert.equal(up.install(), true);
  assert.deepEqual(fake.installArgs, [true, true]);
  assert.ok(changes.includes('downloading'));
  assert.ok(changes.includes('ready'));
});

test('reports up to date and errors', async () => {
  const fake = fakeUpdater();
  const up = createUpdater({ updater: fake, currentVersion: '0.2.0' });
  await up.check();
  fake.emit('update-not-available', { version: '0.2.0' });
  assert.equal(up.state().status, 'current');
  assert.ok(up.state().checkedAt);

  await up.check();
  fake.emit('error', new Error('network down'));
  assert.equal(up.state().status, 'error');
  assert.equal(up.state().error, 'network down');

  const failing = fakeUpdater();
  failing.checkForUpdates = async () => {
    throw new Error('offline');
  };
  const up2 = createUpdater({ updater: failing });
  await up2.check();
  assert.equal(up2.state().status, 'error');
  assert.equal(up2.state().error, 'offline');
});

test('start checks after the first delay and stop clears the timer', async () => {
  const fake = fakeUpdater();
  const up = createUpdater({ updater: fake, firstDelay: 5, interval: 10_000 });
  up.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(fake.checks, 1);
  up.stop();
});

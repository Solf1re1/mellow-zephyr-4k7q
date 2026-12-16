const fs = require('fs');
const path = require('path');
const { compileCSharp } = require('./win-csc');

const ROOT = path.join(__dirname, '..');
const BUILD = path.join(ROOT, 'build', 'bin');
const OUT = path.join(BUILD, 'panefall-window-tracker.exe');
const SRC = path.join(ROOT, 'native', 'win', 'WindowTracker.cs');

/** Compiles the Windows window tracker helper. Pass { ifNeeded: true } to skip when it is up to date. */
function buildWinHelper({ ifNeeded = false } = {}) {
  if (ifNeeded && fs.existsSync(OUT) && fs.statSync(OUT).mtimeMs >= fs.statSync(SRC).mtimeMs) {
    return OUT;
  }
  fs.mkdirSync(BUILD, { recursive: true });
  console.log('[panefall] Compiling native Windows window tracker...');
  compileCSharp(SRC, OUT);
  console.log('[panefall] Built ' + OUT);
  return OUT;
}

module.exports = { buildWinHelper, OUT, SRC };

if (require.main === module) {
  buildWinHelper({ ifNeeded: process.argv.includes('--if-needed') });
}

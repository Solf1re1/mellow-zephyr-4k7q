const fs = require('fs');
const path = require('path');
const { compileCSharp } = require('./win-csc');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'Panefall.exe');
const SRC = path.join(ROOT, 'scripts', 'Launcher.cs');

/** Compiles the Windows launcher (Panefall.exe). Pass { ifNeeded: true } to skip when it is up to date. */
function buildWinLauncher({ ifNeeded = false } = {}) {
  if (ifNeeded && fs.existsSync(OUT) && fs.statSync(OUT).mtimeMs >= fs.statSync(SRC).mtimeMs) {
    return OUT;
  }
  console.log('[panefall] Compiling Windows launcher...');
  compileCSharp(SRC, OUT);
  console.log('[panefall] Built ' + OUT);
  return OUT;
}

module.exports = { buildWinLauncher, OUT, SRC };

if (require.main === module) {
  buildWinLauncher({ ifNeeded: process.argv.includes('--if-needed') });
}

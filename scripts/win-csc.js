// Finds the C# compiler that ships with the .NET Framework and runs it.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

/** Returns the path to csc.exe, or throws if no .NET Framework compiler is installed. */
function findCsc() {
  const chosen = process.env.CSC;
  if (chosen && fs.existsSync(chosen)) return chosen;
  const winDir = process.env.WINDIR || process.env.SystemRoot;
  if (!winDir) throw new Error('WINDIR is not set; cannot find the .NET Framework compiler.');
  for (const edition of ['Framework64', 'Framework']) {
    const base = path.join(winDir, 'Microsoft.NET', edition);
    if (!fs.existsSync(base)) continue;
    const versions = fs.readdirSync(base).sort().reverse();
    for (const version of versions) {
      const csc = path.join(base, version, 'csc.exe');
      if (fs.existsSync(csc)) return csc;
    }
  }
  throw new Error('Could not find csc.exe in ' + path.join(winDir, 'Microsoft.NET') + '. Set CSC to its full path.');
}

function compileCSharp(src, out, target = 'winexe') {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  execFileSync(findCsc(), ['/target:' + target, '/optimize+', '/out:' + out, src], { stdio: 'inherit' });
}

module.exports = { findCsc, compileCSharp };

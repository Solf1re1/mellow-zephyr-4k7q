// Small rotating log in <userData>/logs/panefall.log for troubleshooting.
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

function file() {
  return path.join(app.getPath('userData'), 'logs', 'panefall.log');
}

function write(level, args) {
  const text = args
    .map((a) => {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');
  const line = `${new Date().toISOString()} ${level} ${text}\n`;
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    if (fs.existsSync(file()) && fs.statSync(file()).size > 1_000_000) {
      fs.renameSync(file(), `${file()}.old`);
    }
    fs.appendFileSync(file(), line);
  } catch {}
  if (level === 'error') console.error(line.trimEnd());
  else console.log(line.trimEnd());
}

module.exports = {
  file,
  info: (...args) => write('info', args),
  warn: (...args) => write('warn', args),
  error: (...args) => write('error', args),
};

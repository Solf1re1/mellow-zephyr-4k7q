// "Now playing" on Windows through the system media session (Spotify, browsers, etc.).
// One PowerShell helper runs while the Quick Panel is open: it reads one JSON command per
// line and writes one JSON reply per line, so polling does not start PowerShell every time.
const { spawn } = require('child_process');

const WORKER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*' })[0]
function Await($op, $type) {
  $m = $asTask.MakeGenericMethod($type)
  $t = $m.Invoke($null, @($op))
  $t.Wait(-1) | Out-Null
  $t.Result
}
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime] | Out-Null
$mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
function Send($value) {
  Write-Output ($value | ConvertTo-Json -Compress -Depth 4)
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    $msg = $line | ConvertFrom-Json
    if ($msg.cmd -eq 'query') {
      $first = $null
      $playing = $null
      foreach ($s in @($mgr.GetSessions())) {
        $info = $s.GetPlaybackInfo()
        $props = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
        if (-not $props.Title) { continue }
        $item = [pscustomobject]@{
          appId = $s.SourceAppUserModelId
          title = $props.Title
          artist = $props.Artist
          playing = ([string]$info.PlaybackStatus -eq 'Playing')
        }
        if ($item.playing) { $playing = $item; break }
        if (-not $first) { $first = $item }
      }
      $best = $playing
      if (-not $best) { $best = $first }
      Send @{ ok = $true; item = $best }
    } elseif ($msg.cmd -eq 'control') {
      $target = $null
      foreach ($s in @($mgr.GetSessions())) {
        if ($s.SourceAppUserModelId -eq $msg.appId) { $target = $s; break }
      }
      $done = $false
      if ($target) {
        $op = $null
        switch ($msg.action) {
          'playpause' { $op = $target.TryTogglePlayPauseAsync() }
          'next' { $op = $target.TrySkipNextAsync() }
          'previous' { $op = $target.TrySkipPreviousAsync() }
        }
        if ($op) {
          $t = $asTask.MakeGenericMethod([System.Boolean]).Invoke($null, @($op))
          $t.Wait(-1) | Out-Null
          $done = $t.Result
        }
      }
      Send @{ ok = $true; done = $done }
    }
  } catch {
    Send @{ ok = $false; error = $_.Exception.Message }
  }
}
`;

let worker = null;
let pending = null;
let buffer = '';
let chain = Promise.resolve();

function appName(appId) {
  const id = String(appId || '').toLowerCase();
  if (id.includes('spotify')) return 'Spotify';
  if (id.includes('msedge')) return 'Edge';
  if (id.includes('brave')) return 'Brave';
  if (id.includes('chrome')) return 'Chrome';
  if (id.includes('firefox')) return 'Firefox';
  if (id.includes('music')) return 'Music';
  const tail = String(appId || '').split(/[!\\]/).pop() || 'Media';
  return tail.replace(/\.exe$/i, '');
}

function finish(reply) {
  if (!pending) return;
  const request = pending;
  pending = null;
  clearTimeout(request.timer);
  request.resolve(reply);
}

function stop() {
  if (pending) {
    clearTimeout(pending.timer);
    pending.resolve({ ok: false });
    pending = null;
  }
  const child = worker;
  worker = null;
  buffer = '';
  if (child) {
    try {
      child.stdin.end();
      child.kill();
    } catch {}
  }
}

function ensureWorker() {
  if (worker && !worker.killed) return worker;
  const encoded = Buffer.from(WORKER_SCRIPT, 'utf16le').toString('base64');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  worker = child;
  buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      try {
        finish(JSON.parse(line));
      } catch {}
    }
  });
  const lost = () => {
    if (worker !== child) return;
    worker = null;
    buffer = '';
    finish({ ok: false });
  };
  child.on('error', lost);
  child.on('exit', lost);
  return child;
}

function send(message, timeoutMs = 4000) {
  const run = () =>
    new Promise((resolve) => {
      let child;
      try {
        child = ensureWorker();
      } catch {
        resolve({ ok: false });
        return;
      }
      const timer = setTimeout(() => {
        if (pending && pending.timer === timer) {
          pending = null;
          stop();
          resolve({ ok: false });
        }
      }, timeoutMs);
      pending = { resolve, timer };
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch {
        clearTimeout(timer);
        pending = null;
        resolve({ ok: false });
      }
    });
  const result = chain.then(run, run);
  chain = result.then(() => null, () => null);
  return result;
}

async function nowPlaying() {
  const reply = await send({ cmd: 'query' });
  const raw = reply && reply.ok && reply.item;
  if (!raw || !raw.title) return null;
  const source = appName(raw.appId);
  return {
    source,
    kind: 'win',
    app: source,
    appId: raw.appId,
    playing: Boolean(raw.playing),
    title: raw.title,
    artist: raw.artist || '',
  };
}

/** Sends play / pause / skip to the Windows media session that is playing. */
async function control(action, current) {
  if (!['playpause', 'next', 'previous'].includes(action)) return false;
  const reply = await send({ cmd: 'control', action, appId: (current && current.appId) || '' });
  return Boolean(reply && reply.ok && reply.done);
}

module.exports = { nowPlaying, control, stop, appName };

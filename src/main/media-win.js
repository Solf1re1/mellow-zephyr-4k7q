// "Now playing" on Windows through the system media session (Spotify, browsers, etc.).
// PowerShell reads the Windows media session; controls use the native helper's media keys.
const { execFile } = require('child_process');

const PREAMBLE = `
$ErrorActionPreference = 'Stop'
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
`;

const QUERY = `${PREAMBLE}
$best = $null
foreach ($s in @($mgr.GetSessions())) {
  $info = $s.GetPlaybackInfo()
  $props = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
  if (-not $props.Title) { continue }
  $status = [string]$info.PlaybackStatus
  $item = [pscustomobject]@{ app = $s.SourceAppUserModelId; title = $props.Title; artist = $props.Artist; status = $status }
  if ($status -eq 'Playing') { $best = $item; break }
  if (-not $best) { $best = $item }
}
if ($best) { $best | ConvertTo-Json -Compress }
`;

function runPowerShell(script, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { timeout, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout).trim())),
    );
  });
}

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

async function nowPlaying() {
  try {
    const out = await runPowerShell(QUERY);
    if (!out) return null;
    const raw = JSON.parse(out);
    if (!raw || !raw.title) return null;
    const source = appName(raw.app);
    return {
      source,
      kind: 'win',
      app: source,
      playing: raw.status === 'Playing',
      title: raw.title,
      artist: raw.artist || '',
    };
  } catch {
    return null;
  }
}

function quote(value) {
  return String(value || '').replace(/'/g, "''");
}

/** Sends play / pause / skip to the Windows media session that is playing. */
async function control(action, current) {
  if (!['playpause', 'next', 'previous'].includes(action)) return false;
  const match = quote((current && (current.source || current.app)) || '').toLowerCase();
  const script = `${PREAMBLE}
$match = '${match}'
$session = $null
foreach ($s in @($mgr.GetSessions())) {
  $id = $s.SourceAppUserModelId.ToLower()
  if ($match -and $id.Contains($match)) { $session = $s; break }
  if (-not $session) { $session = $s }
}
if ($session) {
  switch ('${action}') {
    'playpause' { $op = $session.TryTogglePlayPauseAsync() }
    'next' { $op = $session.TrySkipNextAsync() }
    'previous' { $op = $session.TrySkipPreviousAsync() }
  }
  $t = $asTask.MakeGenericMethod([System.Boolean]).Invoke($null, @($op))
  $t.Wait(-1) | Out-Null
  if ($t.Result) { 'ok' }
}
`;
  try {
    return (await runPowerShell(script)) === 'ok';
  } catch {
    return false;
  }
}

module.exports = { nowPlaying, control, appName, QUERY };

# verify.ps1 -- read-only prerequisite checks for the @local/dsh-ai-teach bundle.
# Usage:
#   powershell -ExecutionPolicy Bypass -File .\verify.ps1
#   powershell -ExecutionPolicy Bypass -File .\verify.ps1 -PluginDir .\dsh-ai-teach
# It never writes files, registry keys or profile data: it only prints OK / FAIL lines.

param(
  [string]$PluginDir = (Join-Path $PSScriptRoot 'dsh-ai-teach'),
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh')
)

$script:fail = 0
$script:warn = 0
function Say([string]$level, [string]$text) {
  if ($level -eq 'OK')   { Write-Host ('[ OK ] ' + $text) }
  if ($level -eq 'WARN') { Write-Host ('[WARN] ' + $text); $script:warn++ }
  if ($level -eq 'FAIL') { Write-Host ('[FAIL] ' + $text); $script:fail++ }
  if ($level -eq 'INFO') { Write-Host ('[info] ' + $text) }
}

Write-Host '== 1. plugin files =='
$need = @(
  'package.json', 'cordis.patch.yml', 'index.js', 'client.js',
  'lib/render.js', 'lib/projection.js', 'lib/prompt.js', 'lib/store.js',
  'lib/tts.js', 'lib/chrome.js', 'lib/settings.js', 'lib/util.js', 'lib/media.js',
  'lib/edge_tts_synth.py',
  'assets/katex/katex.min.css', 'assets/katex/katex.min.js', 'assets/katex/katex.mjs',
  'locale/zh.json', 'locale/en.json', 'icon.svg', 'README.md'
)
if (-not (Test-Path -LiteralPath $PluginDir)) {
  Say 'FAIL' ("plugin dir not found: " + $PluginDir)
} else {
  $pluginDirAbs = (Resolve-Path -LiteralPath $PluginDir).Path
  Say 'OK' ("plugin dir: " + $pluginDirAbs)
  $missing = @()
  foreach ($f in $need) { if (-not (Test-Path -LiteralPath (Join-Path $pluginDirAbs $f))) { $missing += $f } }
  if ($missing.Count -eq 0) { Say 'OK' ("all " + $need.Count + " expected files present") }
  else { Say 'FAIL' ("missing files: " + ($missing -join ', ')) }
  try {
    $pkg = Get-Content -LiteralPath (Join-Path $pluginDirAbs 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Say 'OK' ("package: " + $pkg.name + " @ " + $pkg.version + " (type=" + $pkg.type + ")")
    if ($pkg.dsh.bundle.patch) { Say 'OK' ("bundle patch: " + $pkg.dsh.bundle.patch) } else { Say 'FAIL' 'package.json missing dsh.bundle.patch' }
    if ($pkg.dsh.client) { Say 'OK' 'web client entry (dsh.client) present' } else { Say 'FAIL' 'package.json missing dsh.client' }
  } catch { Say 'FAIL' ("cannot parse package.json: " + $_.Exception.Message) }
}

Write-Host ''
Write-Host '== 2. profile registration =='
$profileDir = Join-Path $DshHome 'profiles\desktop'
$profilePkg = Join-Path $profileDir 'package.json'
if (-not (Test-Path -LiteralPath $profilePkg)) {
  Say 'WARN' ("profile package.json not found: " + $profilePkg + " (set -DshHome if your DSH_HOME differs)")
} else {
  try {
    $p = Get-Content -LiteralPath $profilePkg -Raw -Encoding UTF8 | ConvertFrom-Json
    $dep = $null
    if ($p.dependencies -and $p.dependencies.PSObject.Properties['@local/dsh-ai-teach']) { $dep = $p.dependencies.'@local/dsh-ai-teach' }
    if ($dep) { Say 'OK' ("dependencies[@local/dsh-ai-teach] = " + $dep) } else { Say 'FAIL' 'dependencies does not list @local/dsh-ai-teach' }
    $bundles = @()
    if ($p.dsh -and $p.dsh.profile -and $p.dsh.profile.bundles) { $bundles = @($p.dsh.profile.bundles) }
    if ($bundles -contains '@local/dsh-ai-teach') { Say 'OK' 'dsh.profile.bundles includes @local/dsh-ai-teach (enabled)' }
    else { Say 'FAIL' 'dsh.profile.bundles does NOT include @local/dsh-ai-teach (plugin disabled / not installed)' }
    $linkPath = Join-Path $profileDir 'node_modules\@local\dsh-ai-teach'
    if (Test-Path -LiteralPath $linkPath) { Say 'OK' ('node_modules link exists: ' + $linkPath) } else { Say 'WARN' ('node_modules link missing: ' + $linkPath + ' (run pnpm install in the profile dir)') }
  } catch { Say 'FAIL' ("cannot parse profile package.json: " + $_.Exception.Message) }
}

Write-Host ''
Write-Host '== 3. python + edge-tts (voice narration) =='
$candidates = @()
if ($env:AI_TEACH_PYTHON) { $candidates += $env:AI_TEACH_PYTHON }
$candidates += @('python', 'python3', 'py')
$foundPy = $null
foreach ($c in $candidates) {
  try {
    $out = & $c -c "import sys, edge_tts; print(sys.version.split()[0] + ' ' + edge_tts.__file__)" 2>&1
    if ($LASTEXITCODE -eq 0) { $foundPy = $c; Say 'OK' ("edge-tts usable with '" + $c + "': " + ($out | Select-Object -First 1)); break }
    else { Say 'INFO' ("'" + $c + "' failed: " + (($out | Out-String).Trim() -replace '\s+', ' ').Substring(0, [Math]::Min(140, (($out | Out-String).Trim() -replace '\s+', ' ').Length))) }
  } catch { Say 'INFO' ("'" + $c + "' not runnable") }
}
if (-not $foundPy) {
  Say 'FAIL' 'no python with edge_tts found. Fix: python -m pip install -U edge-tts  (or set AI_TEACH_PYTHON to a working python.exe)'
}

Write-Host ''
Write-Host '== 4. Chrome / Edge (screenshot self-check + PDF export) =='
$chrome = $null
if ($env:AI_TEACH_CHROME -and (Test-Path -LiteralPath $env:AI_TEACH_CHROME)) { $chrome = $env:AI_TEACH_CHROME }
if (-not $chrome) {
  $paths = @(
    'C:\Program Files\Google\Chrome\Application\chrome.exe',
    'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe'),
    'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
  )
  foreach ($p in $paths) { if (Test-Path -LiteralPath $p) { $chrome = $p; break } }
}
if ($chrome) { Say 'OK' ('browser found: ' + $chrome) } else { Say 'FAIL' 'no Chrome/Edge found. Install Chrome or set AI_TEACH_CHROME to the exe path.' }

Write-Host ''
Write-Host '== 5. optional speech-to-text model =='
$model = Join-Path $env:USERPROFILE '.dsh\speech-to-text\sensevoice\models\sensevoice-onnx\model.int8.onnx'
if (Test-Path -LiteralPath $model) {
  $mb = [math]::Round((Get-Item -LiteralPath $model).Length / 1MB, 1)
  Say 'OK' ('SenseVoice model present (' + $mb + ' MB): ' + $model)
} else {
  Say 'WARN' 'SenseVoice model not downloaded yet (optional). Prepare it from Settings > AI jiangke, or ignore if you only type questions.'
}

Write-Host ''
Write-Host ('== summary: FAIL=' + $script:fail + ' WARN=' + $script:warn + ' ==')
if ($script:fail -eq 0) { Write-Host 'Prerequisites look good. If the plugin is new, restart DSH (or plugin_manager set_plugin false->true) and refresh the page.' }
else { Write-Host 'Fix the FAIL items above, then re-run this script.' }
exit $script:fail

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$targetExe = Join-Path $repoRoot 'release\win-unpacked\Agent Cowork Platform.exe'
$workingDir = Join-Path $repoRoot 'release\win-unpacked'
$iconPath = Join-Path $repoRoot 'apps\desktop\assets\icon.ico'
$desktopDir = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktopDir 'Agent Cowork Platform.lnk'

if (-not (Test-Path -LiteralPath $targetExe)) {
  throw "Desktop executable not found: $targetExe. Please run 'npm.cmd run desktop:dist' first."
}
if (-not (Test-Path -LiteralPath $iconPath)) {
  throw "Desktop icon not found: $iconPath."
}

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $targetExe
$shortcut.WorkingDirectory = $workingDir
$shortcut.IconLocation = "$iconPath,0"
$shortcut.Description = 'Agent Cowork Platform Desktop Workbench'
$shortcut.Save()

Write-Output "Created desktop shortcut: $shortcutPath"

param(
    [switch]$Reinstall
)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw '未检测到 Node.js。请安装 Node.js 24.22.1 或更高 Node 24 版本（例如 winget install --id OpenJS.NodeJS.24），然后重新打开 PowerShell。'
}
& node scripts/check-prerequisites.mjs
if ($LASTEXITCODE -ne 0) { throw 'Node.js 或 Git 前置条件检查失败。' }
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) { throw '未检测到 npm.cmd。请确认 Node.js 24 安装完整。' }

function Invoke-NpmCmd {
    param([string[]]$Arguments, [string]$FailureMessage)
    # npm 11 会将 allowScripts 等提示输出到 stderr；避免 PowerShell 将非终止警告误判为异常中断
    $previousErrorAction = $ErrorActionPreference
    $hasNativePref = Test-Path variable:PSNativeCommandUseErrorActionPreference
    if ($hasNativePref) { $previousNativePref = $PSNativeCommandUseErrorActionPreference; $PSNativeCommandUseErrorActionPreference = $false }
    try {
        $ErrorActionPreference = 'Continue'
        & npm.cmd @Arguments
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousErrorAction
        if ($hasNativePref) { $PSNativeCommandUseErrorActionPreference = $previousNativePref }
    }
    if ($code -ne 0) { throw "$FailureMessage (exit code $code)" }
}

$hasDeps = Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules')
$hasDist = Test-Path -LiteralPath (Join-Path $PSScriptRoot 'apps\web\dist\index.html')

if (-not $Reinstall -and $hasDeps -and $hasDist) {
    Write-Host '[1/4] 检测到 node_modules 与前端构建产物已存在，跳过重复 npm.cmd ci（如需强制重装请传入 -Reinstall）。'
} else {
    Write-Host '[1/4] 正在安装锁定依赖 (npm.cmd ci)...'
    Invoke-NpmCmd -Arguments @('ci') -FailureMessage '依赖安装失败'
}

$supportsPairing = $hasDist -and (Select-String -LiteralPath 'apps\web\dist\index.html' -SimpleMatch 'user-pairing-v1' -Quiet)
if (-not $Reinstall -and $supportsPairing) {
    Write-Host '[2/4] 已有支持当前配对方式的前端，跳过重复构建。'
} else {
    Write-Host '[2/4] 正在构建应用 (npm.cmd run build)...'
    Invoke-NpmCmd -Arguments @('run', 'build') -FailureMessage '应用构建失败'
}

Write-Host '[3/4] 正在检查本机 AI 工具与环境 (npm.cmd run doctor)...'
Invoke-NpmCmd -Arguments @('run', 'doctor') -FailureMessage 'AI 工具诊断失败'

Write-Host '[4/4] 正在启动本地服务...'
Write-Host '请打开服务即将显示的本机地址，输入此窗口中的一次性配对码。'
Write-Host '使用期间请保持窗口打开。按回车可获取新码，按 Ctrl+C 停止服务。'
Invoke-NpmCmd -Arguments @('start') -FailureMessage '服务启动或运行异常退出'
exit 0

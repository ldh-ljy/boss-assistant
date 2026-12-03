$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host '请先安装 Node.js 24.15 或更新版本。' -ForegroundColor Yellow
    Read-Host '按回车退出'
    exit 1
}
$nodeParts = (& node --version).TrimStart('v').Split('.')
$nodeMajor = [int]$nodeParts[0]
$nodeMinor = [int]$nodeParts[1]
if ($nodeMajor -lt 24 -or ($nodeMajor -eq 24 -and $nodeMinor -lt 15)) {
    Write-Host '需要 Node.js 24.15 或更新版本，请先升级。' -ForegroundColor Yellow
    Read-Host '按回车退出'
    exit 1
}
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules\tsx'))) {
    & npm.cmd ci
    if ($LASTEXITCODE -ne 0) { Read-Host '依赖安装失败，按回车退出'; exit $LASTEXITCODE }
}
Write-Host '向前 · BOSS 求职助手' -ForegroundColor Green
Write-Host '面板地址：http://127.0.0.1:3789'
Write-Host '保持此窗口运行；关闭窗口或按 Ctrl+C 会停止服务。'
& npm.cmd start
if ($LASTEXITCODE -ne 0) { Read-Host '启动失败，按回车退出' }

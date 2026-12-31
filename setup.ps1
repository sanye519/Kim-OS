<#
.SYNOPSIS
    Kim OS Windows 一键环境初始化脚本
.DESCRIPTION
    检查 Node.js (>= 20)、安装依赖、生成 .env（不覆盖已有配置），并可选运行轻量冒烟检查。
    注意：可选扩展、MCP 与技能均不会强制打包或安装，按需在「设置 → 插件选配」启用即可。
#>
param(
    [switch]$Check,
    [switch]$Start
)

$ErrorActionPreference = 'Continue'
$RootDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
Set-Location $RootDir

function Invoke-NativeChecked {
    param(
        [string]$FilePath,
        [string[]]$Arguments
    )
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $FilePath @Arguments
        return $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevPref
    }
}

Write-Host ''
Write-Host '============================================' -ForegroundColor Cyan
Write-Host '  Kim OS — Windows 一键配置' -ForegroundColor Cyan
Write-Host '============================================' -ForegroundColor Cyan
Write-Host ''

function Resolve-NodeExe {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'nodejs\current\node.exe'),
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe')
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path $c)) { return $c }
    }
    return $null
}

$nodeExe = Resolve-NodeExe
if (-not $nodeExe) {
    Write-Host '[X] 未检测到 Node.js（最低 >= 20.0.0；若同时用最新版 Kimi Code CLI 2.12+ 推荐装 Node 24 LTS）。' -ForegroundColor Red
    Write-Host '    推荐安装方式：' -ForegroundColor Yellow
    Write-Host '      winget install OpenJS.NodeJS.LTS' -ForegroundColor White
    Write-Host '    安装完成后重新打开终端并再次运行：powershell -ExecutionPolicy Bypass -File .\setup.ps1' -ForegroundColor Yellow
    exit 1
}

$nodeVerRaw = (& $nodeExe -v).Trim()
$nodeMajor = 0
if ($nodeVerRaw -match '^v(\d+)') { $nodeMajor = [int]$Matches[1] }
if ($nodeMajor -lt 20) {
    Write-Host "[X] 当前 Node.js 版本为 $nodeVerRaw，最低要求 v20.0.0（推荐 Node 24 LTS）。" -ForegroundColor Red
    Write-Host '    请先升级 Node.js LTS 后再运行：powershell -ExecutionPolicy Bypass -File .\setup.ps1' -ForegroundColor Yellow
    exit 1
}
Write-Host "[OK] Node.js $nodeVerRaw ($nodeExe)" -ForegroundColor Green
if ($nodeMajor -lt 24) {
    Write-Host '[!] 提示：Kim OS 可正常运行在当前 Node 版本；若准备安装最新版 Kimi Code CLI (2.12+)，建议升级至 Node 24 LTS。' -ForegroundColor Yellow
}

$envFile = Join-Path $RootDir '.env'
$envExample = Join-Path $RootDir '.env.example'
if (-not (Test-Path $envFile) -and (Test-Path $envExample)) {
    Copy-Item -Path $envExample -Destination $envFile
    Write-Host '[OK] 已从 .env.example 生成默认 .env（可根据需要调整端口/代理/数据目录）' -ForegroundColor Green
} elseif (Test-Path $envFile) {
    Write-Host '[OK] 检测到已有 .env，保留现有本机配置' -ForegroundColor Green
}

$nodeDir = Split-Path $nodeExe -Parent
$npmCmd = Join-Path $nodeDir 'npm.cmd'
if (-not (Test-Path $npmCmd)) {
    $npmFound = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if ($npmFound) { $npmCmd = $npmFound.Source } else { $npmCmd = 'npm' }
}

Write-Host '[..] 正在安装根目录与前端构建依赖（仅核心运行时，不强制安装外部插件与 Skills）...' -ForegroundColor Cyan
$rootInstallCode = Invoke-NativeChecked -FilePath $npmCmd -Arguments @('install', '--no-audit', '--no-fund')
if ($rootInstallCode -ne 0) {
    Write-Host '[X] npm install 失败，请检查网络或代理设置后重试。' -ForegroundColor Red
    exit $rootInstallCode
}
if (Test-Path (Join-Path $RootDir 'web\package.json')) {
    $webInstallCode = Invoke-NativeChecked -FilePath $npmCmd -Arguments @('--prefix', 'web', 'install', '--no-audit', '--no-fund')
    if ($webInstallCode -ne 0) {
        Write-Host '[X] web 前端依赖安装失败，请检查网络或代理设置后重试。' -ForegroundColor Red
        exit $webInstallCode
    }
}
Write-Host '[OK] npm 依赖安装完成' -ForegroundColor Green

$agyCmd = Get-Command agy -ErrorAction SilentlyContinue
if ($agyCmd) {
    Write-Host "[OK] 检测到 Antigravity CLI: $($agyCmd.Source)" -ForegroundColor Green
} else {
    Write-Host '[!] 未在 PATH 中检测到 agy CLI（反重力模型内核）。' -ForegroundColor Yellow
    Write-Host '    若需调用官方 Antigravity 模型，请运行官方安装命令：irm https://antigravity.google/cli/install.ps1 | iex' -ForegroundColor DarkGray
}

$kimiCmd = Get-Command kimi -ErrorAction SilentlyContinue
if ($kimiCmd) {
    Write-Host "[OK] 检测到 Kimi Code CLI: $($kimiCmd.Source)" -ForegroundColor Green
} else {
    Write-Host '[!] 未在 PATH 中检测到 kimi CLI（第三方供应商模型内核）。' -ForegroundColor Yellow
    Write-Host '    若需接入 DeepSeek / Kimi / MiniMax / OpenAI / Anthropic 等第三方 API，请安装：npm i -g @moonshot-ai/kimi-code@latest' -ForegroundColor DarkGray
}

if ($Check) {
    Write-Host '[..] 正在运行轻量结构与接口冒烟检查 (npm run check:fast)...' -ForegroundColor Cyan
    $checkCode = Invoke-NativeChecked -FilePath $npmCmd -Arguments @('run', 'check:fast')
    if ($checkCode -ne 0) {
        Write-Host '[X] 冒烟检查未通过，请查看上方输出。' -ForegroundColor Red
        exit $checkCode
    }
    Write-Host '[OK] 轻量冒烟检查通过' -ForegroundColor Green
}

Write-Host ''
Write-Host '初始化完成！常用启动方式：' -ForegroundColor Green
Write-Host '  直接启动：      npm start' -ForegroundColor White
Write-Host '  带自守护启动：  powershell -ExecutionPolicy Bypass -File .\run.ps1' -ForegroundColor White
Write-Host '  工作台地址：    http://127.0.0.1:7791/' -ForegroundColor Cyan
Write-Host ''
Write-Host '提示：可选扩展、MCP 与技能均保持解耦按需配置，启动后可在「设置 → 插件选配」按需启用。' -ForegroundColor DarkGray
Write-Host ''

if ($Start) {
    Write-Host '[..] 正在启动 Kim OS...' -ForegroundColor Cyan
    & $nodeExe server.mjs
}

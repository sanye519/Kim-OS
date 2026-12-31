# AgyAcp 启动器 —— 计划任务或命令行调用
$ErrorActionPreference = 'Continue'
$mutex = New-Object System.Threading.Mutex($false, 'Local\AgyAcpSupervisor')
if (-not $mutex.WaitOne(0)) { exit 0 }
# 保留用户终端里显式设置的 HTTP_PROXY/HTTPS_PROXY，仅补齐本机回环直连避免本地回调误走代理
$curNoProxy = [System.Environment]::GetEnvironmentVariable('NO_PROXY', 'Process')
$noProxyVal = if ([string]::IsNullOrWhiteSpace($curNoProxy)) { '127.0.0.1,localhost,::1' } else { "$curNoProxy,127.0.0.1,localhost,::1" }
foreach ($k in @('NO_PROXY', 'no_proxy')) {
    try { [System.Environment]::SetEnvironmentVariable($k, $noProxyVal, 'Process') } catch { }
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
    $node = $nodeCmd.Source
} else {
    $nodeCandidates = @(
        (Join-Path $env:LOCALAPPDATA 'nodejs\current\node.exe'),
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe')
    )
    $node = $nodeCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
    if (-not $node) {
        $wbVersions = Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions'
        $latest = Get-ChildItem $wbVersions -Directory -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
        if ($latest) { $node = Join-Path $latest.FullName 'node.exe' }
    }
}
if (-not $node -or -not (Test-Path $node)) {
    throw 'node.exe not found; install Node.js (>= 20, recommended Node 24 LTS) and reopen your terminal'
}

$dir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
# 自动加载项目根目录 .env（仅填充当前进程尚未设置的变量），确保 AGY_ACP_PORT 等配置生效
$envFile = Join-Path $dir '.env'
if (Test-Path $envFile) {
    foreach ($rawLine in (Get-Content -Path $envFile -Encoding UTF8 -ErrorAction SilentlyContinue)) {
        $line = $rawLine.Trim()
        if (-not $line -or $line.StartsWith('#')) { continue }
        if ($line -match '^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
            $ek = $Matches[1]
            $ev = $Matches[2].Trim()
            if (($ev.StartsWith('"') -and $ev.EndsWith('"') -and $ev.Length -ge 2) -or ($ev.StartsWith("'") -and $ev.EndsWith("'") -and $ev.Length -ge 2)) {
                $ev = $ev.Substring(1, $ev.Length - 2)
            }
            $existingVal = [System.Environment]::GetEnvironmentVariable($ek, 'Process')
            if ([string]::IsNullOrEmpty($existingVal)) {
                try { [System.Environment]::SetEnvironmentVariable($ek, $ev, 'Process') } catch { }
            }
        }
    }
}
$port = if ($env:AGY_ACP_PORT) { [int]$env:AGY_ACP_PORT } else { 7791 }
Set-Location $dir

$logDir = Join-Path $dir 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$stamp = Get-Date -Format 'yyyy-MM-dd'
$outLog = Join-Path $logDir "stdout-$stamp.log"
$errLog = Join-Path $logDir "stderr-$stamp.log"
$supLog = Join-Path $logDir "supervisor-$stamp.log"

$owners = (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue).OwningProcess
foreach ($procId in ($owners | Select-Object -Unique)) {
    $procInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue
    $procName = if ($procInfo) { [string]$procInfo.Name } else { '' }
    $procCmd = if ($procInfo) { [string]$procInfo.CommandLine } else { '' }
    $isKimOsNode = ($procName -match '^node(?:\.exe)?$') -and ($procCmd -match '(?i)server\.mjs')
    if ($isKimOsNode) {
        "$(Get-Date -Format s) killing stale pid=$procId (Kim OS node) on $port" | Out-File $outLog -Append -Encoding utf8
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    } else {
        "$(Get-Date -Format s) port $port is occupied by non-KimOS process pid=$procId ($procName); refusing to kill" | Out-File $supLog -Append -Encoding utf8
    }
}

# 自守护：对拉起的子进程用 WaitForExit 事件式等待（崩溃 0 延迟重启），仅每 30 秒做一次端口僵死兜底检查
$fail = 0
$child = $null
$childStart = Get-Date
while ($true) {
    if ($child -and -not $child.HasExited) {
        $exited = $child.WaitForExit(30000)
        if (-not $exited) {
            $stillListening = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($stillListening) { continue }
        }
    } else {
        $listening = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($listening) {
            Start-Sleep -Seconds 10
            continue
        }
    }

    $stamp = Get-Date -Format 'yyyy-MM-dd'
    $outLog = Join-Path $logDir "stdout-$stamp.log"
    $errLog = Join-Path $logDir "stderr-$stamp.log"
    $supLog = Join-Path $logDir "supervisor-$stamp.log"

    if ($child) {
        $ran = [int]((Get-Date) - $childStart).TotalSeconds
        if ($child.HasExited) {
            "$(Get-Date -Format s) node exited code=$($child.ExitCode) after=${ran}s" | Out-File $supLog -Append -Encoding utf8
        } else {
            "$(Get-Date -Format s) node not listening, killing pid=$($child.Id) after=${ran}s" | Out-File $supLog -Append -Encoding utf8
            Stop-Process -Id $child.Id -Force -ErrorAction SilentlyContinue
        }
        if ($ran -ge 60) { $fail = 0 } else { $fail++ }
    }

    "$(Get-Date -Format s) starting node (fail=$fail)" | Out-File $supLog -Append -Encoding utf8
    $childStart = Get-Date
    $child = Start-Process -FilePath $node -ArgumentList 'server.mjs' -WorkingDirectory $dir `
        -RedirectStandardOutput $outLog -RedirectStandardError $errLog -WindowStyle Hidden -PassThru

    # 最多等 60 秒让端口就绪
    $ok = $false
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Seconds 1
        if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { $ok = $true; break }
        if ($child.HasExited) { break }
    }
    if (-not $ok) {
        $wait = @(3, 10, 30, 60)[[Math]::Min($fail, 3)]
        Start-Sleep -Seconds $wait
    } else {
        $fail = 0
    }
}


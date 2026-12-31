<#
.SYNOPSIS
  侧耳（dsh-our-ear）通用安装器 —— PowerShell 5.1 兼容。

.DESCRIPTION
  把「侧耳」装到 <EAR_HOME>（默认 %USERPROFILE%\.dsh\our-ear）：
    1) 找 Python → pip install --disable-pip-version-check --only-binary=:all: --upgrade
       --target <EAR_HOME>\pylib --timeout 60 --retries 2 -r requirements.txt
       不建 venv（venv 自带的旧 pip 25.0.1 在 Windows 上会卡死）；依赖装进 <EAR_HOME>\pylib，
       PYTHONPATH 由 start-ear.cmd 负责设置。pylib 下核心 numpy / sherpa_onnx / onnxruntime 都在
       即视为 ready（幂等跳过 pip）。soundcard 是实时听可选组件：缺或安装失败只警告，
       不影响离线功能、不判整脚本失败（pip 整体失败时会回退只装核心三个包）。
    2) ffmpeg / ffprobe：PATH 已有就跳过；否则下载到 <EAR_HOME>\bin（来源与 sha256 见 models.manifest.json 的 ffmpeg 段）
    3) 按 models.manifest.json 下载模型（size + sha256 校验通过才落地；已存在且校验通过就跳过）
       档案（tar.bz2）先校验压缩包再解压，并用 verify_files 逐项复核。
  幂等：重复运行只会跳过已完整的项。
  说明：深听（audio-llm）的 llama-cli.exe 是可选件，安装器不提供（不编译）。
        见 docs/INSTALL.md，或把 llama-cli.exe 放到 <EAR_HOME>\llama\{vulkan,cpu}\。
        缺了它时 /ask 返回 MODEL_NOT_CONFIGURED，其余功能正常。

.PARAMETER Home
  EAR_HOME。默认取环境变量 EAR_HOME，否则 %USERPROFILE%\.dsh\our-ear。

.PARAMETER Models
  core = 只装离线核心模型（SenseVoice + VAD + 说话人 + 事件标签）
  all  = 能下的都下（core + m2 + m3，默认）
  none = 不下载任何模型
  m2   = 只装 MiDashengLM 深听模型（还需自备 llama-cli）
  m3   = 只装流式中文 ASR 模型

.PARAMETER SkipDeps
  跳过 Python 依赖安装（不建 pylib；模型与 ffmpeg 步骤不受影响）。

.PARAMETER DryRun
  只打印计划，不下载、不建目录、不写任何文件。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -DryRun
  powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Home 'C:\Users\me\ear' -Models core
#>
[CmdletBinding()]
param(
    [Alias('Home')]
    [string]$HomeDir = '',

    [ValidateSet('core', 'all', 'none', 'm2', 'm3')]
    [string]$Models = 'all',

    [switch]$SkipDeps,

    [switch]$DryRun,

    # 可选：换成别的清单（测试用）；默认用本脚本同目录的 models.manifest.json
    [string]$Manifest = ''
)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

# 确保 Windows PowerShell 5.1 的 HTTPS 请求启用 TLS 1.2（PS 5.1 默认可能只开旧协议；PS7/.NET Core 下无副作用）
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch { }

# ---------------------------------------------------------------------------
# 全局状态
# ---------------------------------------------------------------------------
if (-not $HomeDir) {
    if ($env:EAR_HOME) { $HomeDir = $env:EAR_HOME }
    else { $HomeDir = Join-Path $env:USERPROFILE '.dsh\our-ear' }
}
$HomeDir = $HomeDir.TrimEnd('\', '/')
if ($HomeDir -match '^[A-Za-z]:$') { $HomeDir = $HomeDir + '\' }   # 盘符根（如 D:\）TrimEnd 后补回 '\'
if (-not $Manifest) { $Manifest = Join-Path $PSScriptRoot 'models.manifest.json' }

$script:HomeRoot = $HomeDir
$script:ModelsRoot = Join-Path $HomeDir 'models'
$script:BinRoot = Join-Path $HomeDir 'bin'
$script:PylibDir = Join-Path $HomeDir 'pylib'
$script:RequiredModules = @('numpy', 'sherpa_onnx', 'onnxruntime')
$script:OptionalModules = @('soundcard')   # 实时听可选组件：缺/装失败只警告
$script:TmpRoot = Join-Path $HomeDir '.install-tmp'
$script:Curl = Join-Path $env:SystemRoot 'system32\curl.exe'
if (-not (Test-Path -LiteralPath $script:Curl -PathType Leaf)) { $script:Curl = $null }
$script:Tar = Join-Path $env:SystemRoot 'system32\tar.exe'
if (-not (Test-Path -LiteralPath $script:Tar -PathType Leaf)) { $script:Tar = $null }

$script:Failures = New-Object System.Collections.ArrayList
$script:ModelSummary = New-Object System.Collections.ArrayList
$script:DepsStatus = '未执行'
$script:FfmpegStatus = '未执行'
$script:Dry = [bool]$DryRun

function Say([string]$msg) { Write-Host $msg }
function Add-Failure([string]$msg) {
    [void]$script:Failures.Add($msg)
    Write-Host ("  [失败] " + $msg)
}

# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------
function Get-Sha256([string]$path) {
    try {
        return (Get-FileHash -LiteralPath $path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
    } catch { return $null }
}

function Test-FileMatch([string]$path, [int64]$size, [string]$sha) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $false }
    try { if ([int64](Get-Item -LiteralPath $path -ErrorAction Stop).Length -ne $size) { return $false } } catch { return $false }
    if (-not $sha) { return $true }
    $h = Get-Sha256 $path
    if (-not $h) { return $false }
    return ($h -eq $sha.ToLowerInvariant())
}

function Format-MB([int64]$bytes) {
    return ('{0:N1}' -f ($bytes / 1MB))
}

# 把 Start-Process 的 ArgumentList 里含空格的参数包上引号
function Quote-Arg([string]$s) {
    if ($s -match '\s') { return '"' + $s.Replace('"', '\"') + '"' }
    return $s
}

# ---------------------------------------------------------------------------
# Python 探测：EAR_PYTHON → DSH runtime → py -3 → python
# ---------------------------------------------------------------------------
$script:SkipPython = $false

function Test-PythonCandidate([string]$exe) {
    if (-not $exe) { return $false }
    if ($exe -like '*\WindowsApps\*') { return $false }   # Windows Store 的 stub，别去点
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { return $false }
    try {
        $out = & $exe -c "import sys; print(sys.version_info[0]*100+sys.version_info[1])" 2>$null
        if ($LASTEXITCODE -eq 0 -and $out) {
            $v = 0
            if ([int]::TryParse(($out | Select-Object -Last 1).Trim(), [ref]$v) -and $v -ge 308) { return $true }
        }
    } catch { }
    return $false
}

function Resolve-Python {
    # 1) EAR_PYTHON
    if ($env:EAR_PYTHON) {
        if (Test-PythonCandidate $env:EAR_PYTHON) { return $env:EAR_PYTHON }
        Say ("  [提示] EAR_PYTHON 指定的 Python 不可用：$env:EAR_PYTHON，继续查找其它来源")
    }
    # 2) DSH runtime（常见位置）
    $dshCands = New-Object System.Collections.ArrayList
    if ($env:LOCALAPPDATA) {
        [void]$dshCands.Add((Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\python\python.exe'))
        $rt = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime'
        if (Test-Path -LiteralPath $rt -PathType Container) {
            try {
                Get-ChildItem -LiteralPath $rt -Directory -ErrorAction SilentlyContinue | ForEach-Object {
                    [void]$dshCands.Add((Join-Path $_.FullName 'dependencies\python\python.exe'))
                }
            } catch { }
        }
    }
    if ($env:USERPROFILE) {
        [void]$dshCands.Add((Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe'))
        $rt2 = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes'
        if (Test-Path -LiteralPath $rt2 -PathType Container) {
            try {
                Get-ChildItem -LiteralPath $rt2 -Directory -ErrorAction SilentlyContinue | ForEach-Object {
                    [void]$dshCands.Add((Join-Path $_.FullName 'dependencies\python\python.exe'))
                }
            } catch { }
        }
    }
    foreach ($c in $dshCands) {
        if (Test-PythonCandidate $c) { return $c }
    }
    # 3) py -3
    $pyLauncher = Get-Command py -ErrorAction SilentlyContinue
    if ($pyLauncher) {
        try {
            $out = & py -3 -c "import sys; print(sys.executable)" 2>$null
            if ($LASTEXITCODE -eq 0 -and $out) {
                $exe = ($out | Select-Object -Last 1).Trim()
                if (Test-PythonCandidate $exe) { return $exe }
            }
        } catch { }
    }
    # 4) python / python3
    foreach ($name in @('python', 'python3')) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source) {
            if (Test-PythonCandidate $cmd.Source) { return $cmd.Source }
        }
    }
    return $null
}

# ---------------------------------------------------------------------------
# Python 依赖：pip install --target <Home>\pylib（不建 venv；PYTHONPATH 由 start-ear.cmd 负责）
# 背景：venv 自带的 pip 25.0.1 在 Windows 上会卡死（连 --dry-run 都卡、CPU 空转），
#       所以直接用找到的 Python（通常是 DSH runtime 自带的 pip 26.x）--target 装到 pylib。
# 核心（numpy / sherpa_onnx / onnxruntime）缺 → 失败；soundcard 是实时听可选组件，
# 缺或安装失败只警告、不影响离线功能、不判整脚本失败。
# ---------------------------------------------------------------------------
function Test-ModulePresent([string]$mod) {
    if (-not (Test-Path -LiteralPath $script:PylibDir -PathType Container)) { return $false }
    $dirHit = Test-Path -LiteralPath (Join-Path $script:PylibDir $mod) -PathType Container
    $distHit = (@(Get-ChildItem -LiteralPath $script:PylibDir -Filter ($mod + '-*.dist-info') -Directory -ErrorAction SilentlyContinue)).Count -gt 0
    return ($dirHit -or $distHit)
}

function Get-PylibMissing {
    $missing = @()
    foreach ($mod in $script:RequiredModules) {
        if (-not (Test-ModulePresent $mod)) { $missing += $mod }
    }
    return $missing
}

function Get-PylibOptionalMissing {
    $missing = @()
    foreach ($mod in $script:OptionalModules) {
        if (-not (Test-ModulePresent $mod)) { $missing += $mod }
    }
    return $missing
}

function Test-PylibReady {
    return (@(Get-PylibMissing).Count -eq 0)
}

function Show-OptionalWarning {
    $optMissing = @(Get-PylibOptionalMissing)
    if ($optMissing.Count -gt 0) {
        Say ("  [警告] 实时听可选组件未装（{0}）；离线功能不受影响。" -f ($optMissing -join ', '))
    }
}

function Install-Deps {
    $req = Join-Path $PSScriptRoot 'requirements.txt'
    if (-not (Test-Path -LiteralPath $req -PathType Leaf)) {
        Say ("[错误] 找不到 requirements.txt：{0}" -f $req)
        return $false
    }
    $pyExe = Resolve-Python
    if (-not $pyExe) {
        Say "[错误] 找不到可用的 Python 3.8+，无法安装 Python 依赖。"
        Say "       可选项：1) 安装 Python 3（勾选 Add to PATH）；2) 设置环境变量 EAR_PYTHON 指向 python.exe；"
        Say "               3) 若已有 DSH 桌面端，安装器会自动探测其 runtime；4) 只装模型/ffmpeg 可加 -SkipDeps。"
        return $false
    }
    $pipVer = (& $pyExe -m pip --version 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
        Say ("[错误] 这个 Python 没有可用的 pip：{0}" -f $pyExe)
        Say "       请改用带 pip 的 Python（用 EAR_PYTHON 指向它），或先修复该 Python 的 pip。"
        return $false
    }
    Say ("[信息] Python：{0}" -f $pyExe)
    Say ("[信息] pip：{0}" -f $pipVer)
    Say ("[信息] 安装依赖到 {0}（pip --target，不建 venv）" -f $script:PylibDir)
    Say ("[信息] 核心依赖：{0}（必需）；实时听可选：{1}" -f ($script:RequiredModules -join ', '), ($script:OptionalModules -join ', '))

    # 1) 先按 requirements.txt 整体安装（含可选 soundcard）
    Say ("[信息] & '{0}' -m pip install --disable-pip-version-check --only-binary=:all: --upgrade --target '{1}' --timeout 60 --retries 2 -r '{2}'" -f $pyExe, $script:PylibDir, $req)
    $pipArgs = @('-m', 'pip', 'install', '--disable-pip-version-check', '--only-binary=:all:', '--upgrade', '--target', $script:PylibDir, '--timeout', '60', '--retries', '2', '-r', $req)
    # 流式打印 pip 输出（否则 pip 慢时控制台看起来卡住）
    & $pyExe @pipArgs 2>&1 | ForEach-Object {
        $line = [string]$_
        if ($line.Trim() -ne '') { Say ("    " + $line) }
    }
    $pipRc = $LASTEXITCODE
    $missing = @(Get-PylibMissing)
    $pipErrored = ($pipRc -ne 0)

    if ($missing.Count -gt 0 -and $pipErrored) {
        # 2) 整体失败（可能是可选 soundcard 拖累）→ 只装核心三个包，确保离线功能可用
        Say ("[警告] 按 requirements.txt 整体安装未成功（pip exit={0}）；可能因可选组件 soundcard 失败。改为只安装核心依赖：{1}" -f $pipRc, ($script:RequiredModules -join ', '))
        $coreArgs = @('-m', 'pip', 'install', '--disable-pip-version-check', '--only-binary=:all:', '--upgrade', '--target', $script:PylibDir, '--timeout', '60', '--retries', '2') + $script:RequiredModules
        & $pyExe @coreArgs 2>&1 | ForEach-Object {
            $line = [string]$_
            if ($line.Trim() -ne '') { Say ("    " + $line) }
        }
        $coreRc = $LASTEXITCODE
        $missing = @(Get-PylibMissing)
        if ($missing.Count -gt 0) {
            Say ("[错误] 核心依赖安装失败（pip exit={0}）。仍缺：{1}" -f $coreRc, ($missing -join ', '))
            Say "       常见原因：网络到 PyPI 不通/超时（可设 PIP_INDEX_URL 换镜像）、Python 版本与 wheel 不兼容、磁盘不足。"
            return $false
        }
        Say ("[信息] 核心依赖已装好（pip exit={0}）" -f $coreRc)
        Show-OptionalWarning
        Say ("[完成] Python 依赖已就绪：{0}" -f $script:PylibDir)
        return $true
    }

    if ($missing.Count -gt 0) {
        Say ("[错误] pip 返回成功，但 {0} 下仍缺核心依赖：{1}（可能被 --only-binary 跳过或版本不兼容）" -f $script:PylibDir, ($missing -join ', '))
        return $false
    }

    if ($pipErrored) {
        Say ("[警告] pip 整体安装返回 exit={0}（可能是实时听可选组件 soundcard 安装失败）；核心依赖已就绪，离线功能不受影响。" -f $pipRc)
    }
    Show-OptionalWarning
    Say ("[完成] Python 依赖已就绪：{0}" -f $script:PylibDir)
    return $true
}

# ---------------------------------------------------------------------------
# 下载：curl.exe 优先（>8MB 走多段并行），没有 curl 就 Invoke-WebRequest
# ---------------------------------------------------------------------------
function Invoke-CurlSimple([string]$url, [string]$outFile, [int]$maxTimeSec) {
    & $script:Curl -L --fail --connect-timeout 20 --max-time $maxTimeSec -s -S -o $outFile $url
    return ($LASTEXITCODE -eq 0)
}

function Try-SegmentedDownload([string]$url, [string]$outFile, [int64]$size) {
    if (-not $script:Curl) { return $false }
    # 分段数：<=64MB 用 4 段；更大用 6 段
    $n = 4
    if ($size -gt 67108864) { $n = 6 }
    $parts = New-Object System.Collections.ArrayList
    $baseLen = [int64][math]::Floor($size / $n)
    $start = [int64]0
    for ($i = 0; $i -lt $n; $i++) {
        $len = $baseLen
        if ($i -eq ($n - 1)) { $len = $size - $start }
        if ($len -le 0) { continue }
        $end = $start + $len - 1
        $pf = ("{0}.seg{1}" -f $outFile, $i)
        Remove-Item -LiteralPath $pf -Force -ErrorAction SilentlyContinue
        [void]$parts.Add(@{ File = $pf; Start = $start; End = $end; Len = $len; Proc = $null })
        $start = $end + 1
    }
    try {
        foreach ($p in $parts) {
            $a = @('-L', '--fail', '--connect-timeout', '20', '--max-time', '3600', '-s', '-S',
                   '-r', ("{0}-{1}" -f $p.Start, $p.End), '-o', $p.File, $url)
            $qa = @()
            foreach ($x in $a) { $qa += (Quote-Arg ([string]$x)) }
            $proc = Start-Process -FilePath $script:Curl -ArgumentList $qa -PassThru -WindowStyle Hidden
            $null = $proc.Handle
            $p.Proc = $proc
        }
        foreach ($p in $parts) {
            try { $p.Proc.WaitForExit() } catch { }
        }
        $allOk = $true
        foreach ($p in $parts) {
            $code = $null
            try { $code = $p.Proc.ExitCode } catch { $code = -1 }
            if ($code -ne 0) {
                $allOk = $false
                Say ("    [段失败] seg exit={0}（range {1}-{2}）" -f $code, $p.Start, $p.End)
            } elseif (-not (Test-Path -LiteralPath $p.File -PathType Leaf) -or ([int64](Get-Item -LiteralPath $p.File).Length -ne $p.Len)) {
                $allOk = $false
                Say ("    [段失败] seg 长度不符（range {0}-{1}）" -f $p.Start, $p.End)
            }
        }
        if (-not $allOk) { return $false }
        $fs = [System.IO.File]::Open($outFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
        try {
            foreach ($p in $parts) {
                $in = [System.IO.File]::OpenRead($p.File)
                try { $in.CopyTo($fs) } finally { $in.Close() }
            }
        } finally { $fs.Close() }
        $merged = [int64](Get-Item -LiteralPath $outFile).Length
        if ($merged -ne $size) {
            Say ("    [合并失败] 大小 {0} != 期望 {1}" -f $merged, $size)
            return $false
        }
        return $true
    } catch {
        Say ("    [分段下载异常] " + $_.Exception.Message)
        return $false
    } finally {
        foreach ($p in $parts) { Remove-Item -LiteralPath $p.File -Force -ErrorAction SilentlyContinue }
    }
}

# 下载到 $dest 并校验；校验不过删除 $dest 并 throw（不落地到最终位置由调用方保证）
function Get-RemoteFile([string]$url, [string]$dest, [int64]$size, [string]$sha) {
    $destDir = Split-Path -Parent $dest
    if ($destDir -and -not (Test-Path -LiteralPath $destDir)) { New-Item -ItemType Directory -Force -Path $destDir | Out-Null }
    Remove-Item -LiteralPath $dest -Force -ErrorAction SilentlyContinue
    try {
        $ok = $false
        $reqErr = ''
        if ($script:Curl) {
            if ($size -gt 8388608) {
                Say ("  [下载] {0} MB（多段并行）: {1}" -f (Format-MB $size), $url)
                $ok = Try-SegmentedDownload $url $dest $size
                if (-not $ok) {
                    Say "  [提示] 分段下载失败，回退单流 curl ..."
                    Remove-Item -LiteralPath $dest -Force -ErrorAction SilentlyContinue
                    Say ("  [下载] {0} MB（单流）: {1}" -f (Format-MB $size), $url)
                    $ok = Invoke-CurlSimple $url $dest 3600
                }
            } else {
                Say ("  [下载] {0} MB（单流）: {1}" -f (Format-MB $size), $url)
                $ok = Invoke-CurlSimple $url $dest 1800
            }
        } else {
            Say ("  [下载] {0} MB（Invoke-WebRequest，超时 300s）: {1}" -f (Format-MB $size), $url)
            try {
                Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $dest -TimeoutSec 300 -ErrorAction Stop
                $ok = $true
            } catch {
                $reqErr = $_.Exception.Message
                Say ("    [提示] Invoke-WebRequest 失败：" + $reqErr)
                $ok = $false
            }
        }
        if (-not $ok -or -not (Test-Path -LiteralPath $dest -PathType Leaf)) {
            if ($reqErr) { throw ("下载失败（网络不可达或 URL 失效）：{0}（{1}）" -f $url, $reqErr) }
            throw "下载失败（网络不可达或 URL 失效）：$url"
        }
        $len = [int64](Get-Item -LiteralPath $dest).Length
        if ($len -ne $size) { throw ("大小不符：期望 {0} 字节，实际 {1} 字节" -f $size, $len) }
        $h = Get-Sha256 $dest
        if (-not $h -or $h -ne $sha.ToLowerInvariant()) { throw ("sha256 不匹配：期望 {0}，实际 {1}" -f $sha, $h) }
    } catch {
        Remove-Item -LiteralPath $dest -Force -ErrorAction SilentlyContinue
        throw
    }
}

# ---------------------------------------------------------------------------
# 归档校验与解压
# ---------------------------------------------------------------------------
function Test-VerifyFiles([string]$baseDir, $verifyFiles) {
    if (-not (Test-Path -LiteralPath $baseDir -PathType Container)) { return $false }
    foreach ($vf in $verifyFiles) {
        $rel = ([string]$vf.path) -replace '/', '\'
        $p = Join-Path $baseDir $rel
        if (-not (Test-FileMatch $p ([int64]$vf.size_bytes) ([string]$vf.sha256))) { return $false }
    }
    return $true
}

# ---------------------------------------------------------------------------
# ffmpeg / ffprobe
# ---------------------------------------------------------------------------
function Setup-Ffmpeg($ffInfo) {
    if (-not $ffInfo) {
        Say "[跳过] 清单里没有 ffmpeg 段，跳过"
        $script:FfmpegStatus = 'skipped (清单无 ffmpeg 段)'
        return
    }
    $ffCmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
    $fpCmd = Get-Command ffprobe -ErrorAction SilentlyContinue
    if ($ffCmd -and $fpCmd) {
        Say ("[跳过] PATH 已有 ffmpeg/ffprobe：{0}" -f $ffCmd.Source)
        $script:FfmpegStatus = 'PATH'
        return
    }
    $ffTarget = Join-Path $script:BinRoot 'ffmpeg.exe'
    $fpTarget = Join-Path $script:BinRoot 'ffprobe.exe'
    if ((Test-Path -LiteralPath $ffTarget -PathType Leaf) -and (Test-Path -LiteralPath $fpTarget -PathType Leaf)) {
        Say ("[跳过] {0} 已有 ffmpeg.exe / ffprobe.exe" -f $script:BinRoot)
        $script:FfmpegStatus = 'ready'
        return
    }
    if ($script:Dry) {
        Say ("[DRY-RUN] ffmpeg/ffprobe 不在 PATH：将下载 {0}（{1} MB）校验后解压到 {2}" -f [string]$ffInfo.version, (Format-MB ([int64]$ffInfo.size_bytes)), $script:BinRoot)
        $script:FfmpegStatus = 'would-download (dry-run)'
        return
    }
    $zip = Join-Path $script:TmpRoot 'ffmpeg.zip'
    $stage = Join-Path $script:TmpRoot 'ffmpeg-extract'
    try {
        Say ("[信息] 安装 ffmpeg/ffprobe（{0}）" -f [string]$ffInfo.version)
        Get-RemoteFile ([string]$ffInfo.url) $zip ([int64]$ffInfo.size_bytes) ([string]$ffInfo.sha256)
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
        New-Item -ItemType Directory -Force -Path $stage | Out-Null
        if ($script:Tar) {
            & $script:Tar -xf $zip -C $stage 2>&1 | Out-Null
            if ($LASTEXITCODE -ne 0) { throw ("tar 解压 ffmpeg zip 失败（exit={0}）" -f $LASTEXITCODE) }
        } else {
            Expand-Archive -LiteralPath $zip -DestinationPath $stage -Force
        }
        $ffSrc = Get-ChildItem -LiteralPath $stage -Recurse -Filter 'ffmpeg.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
        $fpSrc = Get-ChildItem -LiteralPath $stage -Recurse -Filter 'ffprobe.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $ffSrc -or -not $fpSrc) { throw "解压后找不到 ffmpeg.exe / ffprobe.exe" }
        New-Item -ItemType Directory -Force -Path $script:BinRoot | Out-Null
        Copy-Item -LiteralPath $ffSrc.FullName -Destination $ffTarget -Force
        Copy-Item -LiteralPath $fpSrc.FullName -Destination $fpTarget -Force
        Say ("[完成] ffmpeg/ffprobe -> {0}" -f $script:BinRoot)
        $script:FfmpegStatus = 'downloaded'
    } catch {
        Add-Failure ("ffmpeg: " + $_.Exception.Message)
        $script:FfmpegStatus = 'failed'
    } finally {
        Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------
Say ''
Say '=============================================='
Say '  侧耳 · 安装器（dsh-our-ear）'
Say '=============================================='
Say ("Home   : {0}" -f $script:HomeRoot)
Say ("Models : {0}" -f $Models)
Say ("DryRun : {0}   SkipDeps: {1}" -f [bool]$DryRun, [bool]$SkipDeps)
Say ("清单   : {0}" -f $Manifest)
Say ''

# --- 读清单 ---
if (-not (Test-Path -LiteralPath $Manifest -PathType Leaf)) {
    Say ("[错误] 找不到模型清单：{0}" -f $Manifest)
    exit 1
}
$mf = $null
try {
    $mf = Get-Content -LiteralPath $Manifest -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
} catch {
    Say ("[错误] 模型清单不是合法 JSON：{0}" -f $Manifest)
    Say ("       " + $_.Exception.Message)
    exit 1
}
$modelList = @($mf.models)
Say ("[信息] 清单条目：{0} 个模型" -f $modelList.Count)

# --- 1) 依赖 ---
Say ''
Say '[1/3] Python 环境与依赖'
if ($SkipDeps) {
    Say '  [跳过] -SkipDeps：不安装 Python 依赖（不建 pylib）'
    $script:DepsStatus = 'skipped (-SkipDeps)'
} elseif ($DryRun) {
    $py = Resolve-Python
    if ($py) { Say ("  [DRY-RUN] 将使用 Python：{0}" -f $py) } else { Say '  [DRY-RUN] 当前找不到 Python 3.8+（真跑时会报可读错误；可用 EAR_PYTHON 指定）' }
    $reqPath = Join-Path $PSScriptRoot 'requirements.txt'
    Say ("  [DRY-RUN] 将执行：pip install --disable-pip-version-check --only-binary=:all: --upgrade --target `"{0}`" --timeout 60 --retries 2 -r `"{1}`"" -f $script:PylibDir, $reqPath)
    $missing = @(Get-PylibMissing)
    $optMissing = @(Get-PylibOptionalMissing)
    if ($missing.Count -eq 0) {
        Say ("  [DRY-RUN] {0} 核心依赖已就绪（{1} 都在）；真跑时会跳过 pip" -f $script:PylibDir, ($script:RequiredModules -join ', '))
        if ($optMissing.Count -gt 0) {
            Say ("  [DRY-RUN] 可选组件未装：{0}（实时听可选；真跑时只警告，离线功能不受影响）" -f ($optMissing -join ', '))
        }
        $script:DepsStatus = 'ready (dry-run)'
    } else {
        Say ("  [DRY-RUN] {0} 缺核心依赖：{1}" -f $script:PylibDir, ($missing -join ', '))
        if ($optMissing.Count -gt 0) {
            Say ("  [DRY-RUN] 可选组件未装：{0}（实时听可选；真跑安装失败只警告）" -f ($optMissing -join ', '))
        }
        $script:DepsStatus = 'would-install (dry-run)'
    }
} else {
    $missing = @(Get-PylibMissing)
    if ($missing.Count -eq 0) {
        Say ("  [跳过] {0} 核心依赖已就绪（{1} 都在）" -f $script:PylibDir, ($script:RequiredModules -join ', '))
        Show-OptionalWarning
        $script:DepsStatus = 'ready'
    } else {
        if (Test-Path -LiteralPath $script:PylibDir -PathType Container) {
            Say ("  [信息] {0} 已存在但缺核心依赖：{1}，用 pip --upgrade --target 补齐" -f $script:PylibDir, ($missing -join ', '))
        }
        if (Install-Deps) { $script:DepsStatus = 'ready' }
        else { $script:DepsStatus = 'failed (pip --target)'; Add-Failure 'Python 依赖安装失败（见上）' }
    }
}

# --- 2) ffmpeg ---
Say ''
Say '[2/3] ffmpeg / ffprobe'
Setup-Ffmpeg $mf.ffmpeg

# --- 3) 模型 ---
Say ''
Say '[3/3] 模型（按清单；已完整则跳过）'
$scope = @()
if ($Models -eq 'all') { $scope = @('core', 'm2', 'm3') }
elseif ($Models -eq 'core') { $scope = @('core') }
elseif ($Models -eq 'm2') { $scope = @('m2') }
elseif ($Models -eq 'm3') { $scope = @('m3') }
else { $scope = @() }

foreach ($m in $modelList) {
    $id = [string]$m.id
    $grp = [string]$m.group
    $kind = [string]$m.kind
    $targetRel = ([string]$m.target) -replace '/', '\'
    $targetAbs = Join-Path $script:ModelsRoot $targetRel
    $isArchive = ($kind -eq 'archive')

    if ($scope -notcontains $grp) {
        $why = if ($Models -eq 'none') { '-Models none' } else { ('-Models {0} 未包含 {1}' -f $Models, $grp) }
        Say ("  [跳过] {0}（{1}；{2}）" -f $id, $grp, $why)
        [void]$script:ModelSummary.Add(@{ Id = $id; Group = $grp; Status = 'missing'; Detail = $why })
        continue
    }

    # 是否已完整
    $ready = $false
    if ($isArchive) { $ready = Test-VerifyFiles $targetAbs $m.verify_files }
    else { $ready = Test-FileMatch $targetAbs ([int64]$m.size_bytes) ([string]$m.sha256) }

    if ($ready) {
        Say ("  [跳过] {0}（{1}）已完整，sha256 校验通过：{2}" -f $id, $grp, $targetAbs)
        [void]$script:ModelSummary.Add(@{ Id = $id; Group = $grp; Status = 'ready'; Detail = $targetAbs })
        continue
    }

    # 已有但坏了 → 提示
    $exists = $false
    if ($isArchive) { $exists = Test-Path -LiteralPath $targetAbs -PathType Container }
    else { $exists = Test-Path -LiteralPath $targetAbs -PathType Leaf }
    if ($exists) { Say ("  [修复] {0}：现有文件/目录校验不通过，重新获取" -f $id) }

    if ($DryRun) {
        if ($isArchive) {
            Say ("  [DRY-RUN] 将下载并解压 {0}（{1}，{2} MB） -> {3}" -f $id, $m.url, (Format-MB ([int64]$m.size_bytes)), $targetAbs)
        } else {
            Say ("  [DRY-RUN] 将下载 {0}（{1} MB） -> {2}" -f $id, (Format-MB ([int64]$m.size_bytes)), $targetAbs)
        }
        [void]$script:ModelSummary.Add(@{ Id = $id; Group = $grp; Status = 'would-download'; Detail = $targetAbs })
        continue
    }

    try {
        if ($isArchive) {
            if (-not $script:Tar) { throw '系统没有 tar.exe（需要 Windows 10 1803+ 自带的 bsdtar）' }
            $dl = Join-Path $script:TmpRoot ($id + '.download')
            $stage = Join-Path $script:TmpRoot ($id + '-extract')
            try {
                Get-RemoteFile ([string]$m.url) $dl ([int64]$m.size_bytes) ([string]$m.sha256)
                Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
                New-Item -ItemType Directory -Force -Path $stage | Out-Null
                & $script:Tar -xf $dl -C $stage 2>&1 | Out-Null
                if ($LASTEXITCODE -ne 0) { throw ("tar 解压失败（exit={0}）" -f $LASTEXITCODE) }
                $leaf = Split-Path -Leaf $targetRel
                $top = Join-Path $stage $leaf
                if (-not (Test-Path -LiteralPath $top -PathType Container)) {
                    $dirs = @(Get-ChildItem -LiteralPath $stage -Directory -ErrorAction SilentlyContinue)
                    if ($dirs.Count -eq 1) { $top = $dirs[0].FullName }
                    else { throw ("压缩包结构不符合预期：找不到顶层目录 {0}" -f $leaf) }
                }
                if (-not (Test-VerifyFiles $top $m.verify_files)) { throw '解压后文件校验失败（verify_files 与清单不符）' }
                $parentDir = Split-Path -Parent $targetAbs
                if (-not (Test-Path -LiteralPath $parentDir)) { New-Item -ItemType Directory -Force -Path $parentDir | Out-Null }
                if (Test-Path -LiteralPath $targetAbs) { Remove-Item -LiteralPath $targetAbs -Recurse -Force }
                Move-Item -LiteralPath $top -Destination $targetAbs
            } finally {
                Remove-Item -LiteralPath $dl -Force -ErrorAction SilentlyContinue
                Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
            }
            Say ("  [完成] {0} 已下载、解压并通过校验：{1}" -f $id, $targetAbs)
            [void]$script:ModelSummary.Add(@{ Id = $id; Group = $grp; Status = 'ok'; Detail = $targetAbs })
        } else {
            $part = $targetAbs + '.part'
            Get-RemoteFile ([string]$m.url) $part ([int64]$m.size_bytes) ([string]$m.sha256)
            $parentDir = Split-Path -Parent $targetAbs
            if (-not (Test-Path -LiteralPath $parentDir)) { New-Item -ItemType Directory -Force -Path $parentDir | Out-Null }
            Move-Item -LiteralPath $part -Destination $targetAbs -Force
            Say ("  [完成] {0} 已下载并通过校验：{1}" -f $id, $targetAbs)
            [void]$script:ModelSummary.Add(@{ Id = $id; Group = $grp; Status = 'ok'; Detail = $targetAbs })
        }
    } catch {
        Add-Failure ("{0}: {1}" -f $id, $_.Exception.Message)
        [void]$script:ModelSummary.Add(@{ Id = $id; Group = $grp; Status = 'failed'; Detail = $_.Exception.Message })
    }
}

# --- 清理临时目录 ---
if (-not $DryRun) {
    if (Test-Path -LiteralPath $script:TmpRoot -PathType Container) {
        $left = @(Get-ChildItem -LiteralPath $script:TmpRoot -Force -ErrorAction SilentlyContinue)
        if ($left.Count -eq 0) { Remove-Item -LiteralPath $script:TmpRoot -Force -ErrorAction SilentlyContinue }
    }
}

# --- 摘要 ---
Say ''
Say '===== 完成摘要 ====='
Say ("Home        : {0}" -f $script:HomeRoot)
Say ("Python依赖  : {0}  [pylib: {1}]" -f $script:DepsStatus, $script:PylibDir)
Say ("ffmpeg      : {0}" -f $script:FfmpegStatus)
Say '模型：'
foreach ($s in $script:ModelSummary) {
    Say ("  [{0}] {1} ({2})  {3}" -f $s.Status, $s.Id, $s.Group, $s.Detail)
}
Say ''
Say '深听可选进阶：安装器不提供 llama-cli.exe（不编译）。见 docs/INSTALL.md，'
Say ("  或把 llama-cli.exe 放到 {0}\llama\{{vulkan,cpu}}\。缺了它 /ask 会返回 MODEL_NOT_CONFIGURED，其余功能正常。" -f $script:HomeRoot)
Say ''
if ($DryRun) {
    Say '[DRY-RUN] 以上只是计划，没有下载或写入任何文件。'
    exit 0
}
if ($script:Failures.Count -gt 0) {
    Say ("有 {0} 个失败项：" -f $script:Failures.Count)
    foreach ($f in $script:Failures) { Say ("  - " + $f) }
    Say '未完成的条目可重跑本脚本补齐（已完整的会自动跳过）。'
    exit 1
}
Say '全部就绪。'
exit 0

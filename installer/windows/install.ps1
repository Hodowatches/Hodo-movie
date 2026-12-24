# AI Movie Studio Khmer - one-click Windows installer (Windows 10/11, 64-bit, PowerShell 5.1).
# Needs no administrator rights and no Python or FFmpeg on the computer. Safe to run again: it
# continues an interrupted download, repairs a broken install, and updates the program.
# Projects and keys in <InstallDir>\data are never touched.
param(
    [string]$InstallDir = "",
    [switch]$Quiet            # no message boxes, does not start the studio (for tests)
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Sys = Join-Path $env:SystemRoot "System32"
$Curl = Join-Path $Sys "curl.exe"
$Tar = Join-Path $Sys "tar.exe"
$Package = Split-Path -Parent $PSScriptRoot
$NeedGB = 6

$Sherpa = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
$SenseVoice = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"      # folder name the studio expects
$SenseVoiceInt8 = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17"
$Whisper = "sherpa-onnx-whisper-small"
$Spleeter = "sherpa-onnx-spleeter-2stems-fp16"
$FF = "ffmpeg-7.1.1-essentials_build"
$Files = @{
    python     = @{ Url = "https://api.nuget.org/v3-flatcontainer/python/3.12.10/python.3.12.10.nupkg"; Sha = "0eb85c2dfccccf1b17352de4c397f69194035b7d37149eacc16f1147d93de3b8" }
    ffmpeg     = @{ Url = "https://github.com/GyanD/codexffmpeg/releases/download/7.1.1/$FF.zip"; Sha = "04861d3339c5ebe38b56c19a15cf2c0cc97f5de4fa8910e4d47e5e6404e4a2d4" }
    vad        = @{ Url = "$Sherpa/asr-models/silero_vad.onnx"; Sha = "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6" }
    speaker    = @{ Url = "$Sherpa/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"; Sha = "53cab20ba8f2eb2f6e2d89ecc18e88ef3222169b61b4419cbc13666744a4574b" }
    sensevoice = @{ Url = "$Sherpa/asr-models/$SenseVoiceInt8.tar.bz2"; Sha = "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e" }
    spleeter   = @{ Url = "$Sherpa/source-separation-models/$Spleeter.tar.bz2"; Sha = "d54561979bd2e08a51e7dbd99ac36bb47564e089eefd403636dbca93e811bba2" }
    whisper    = @{ Url = "$Sherpa/asr-models/$Whisper.tar.bz2"; Sha = "486a46afbb7ba798507190ffe02fea2dd726049af212e774537efac6afb210a6" }
}

function Show-Box([string]$Text, [string]$Icon) {
    if ($Quiet) { return }
    try {
        Add-Type -AssemblyName System.Windows.Forms
        $top = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }
        [void][System.Windows.Forms.MessageBox]::Show($top, $Text, "AI Movie Studio Khmer", "OK", $Icon)
        $top.Dispose()
    } catch { }
}

# An error whose Khmer text is shown to the person as it is.
function Stop-Install([string]$English, [string]$Khmer) {
    $e = New-Object System.Exception $English
    $e.Data["khmer"] = $Khmer
    throw $e
}

function Step([int]$N, [string]$Text) {
    Write-Host ""
    Write-Host "[$N/6] $Text" -ForegroundColor Cyan
}

function Invoke-Tool([string]$Exe, [string[]]$Arguments) {
    # Native tools write progress to stderr; that must not count as an error in PowerShell 5.1.
    $old = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try { & $Exe @Arguments | Out-Host } finally { $ErrorActionPreference = $old }
    return $LASTEXITCODE
}

function Test-Sha([string]$Path, [string]$Sha) {
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -eq $Sha
}

function Get-Download([string]$Name) {
    $url = $Files[$Name].Url
    $sha = $Files[$Name].Sha
    $out = Join-Path $Tmp ($url -replace '.*/', '')
    if (Test-Sha $out $sha) { return $out }
    $part = "$out.part"
    for ($try = 1; $try -le 6; $try++) {
        $code = Invoke-Tool $Curl @("-fL", "--connect-timeout", "30", "--speed-limit", "1000", "--speed-time", "60", "-C", "-", "--progress-bar", "-o", $part, $url)
        if (Test-Sha $part $sha) {
            Move-Item -LiteralPath $part -Destination $out -Force
            return $out
        }
        # Finished but wrong (0) or cannot be resumed (33, or 22 again and again): start this file again.
        if (($code -in 0, 33 -or ($code -eq 22 -and $try -ge 3)) -and (Test-Path -LiteralPath $part)) { Remove-Item -LiteralPath $part -Force }
        Write-Host "  The connection stopped. Trying again ($try of 6)..." -ForegroundColor Yellow
        Start-Sleep -Seconds ([Math]::Min(5 * $try, 20))
    }
    Stop-Install "Download failed: $url" "ទាញយកមិនបានទេ។ សូមពិនិត្យអ៊ីនធឺណិត រួចចុច INSTALL ម្ដងទៀត។ វានឹងបន្តពីកន្លែងដែលនៅសល់។"
}

function Expand-Tar([string]$Archive, [string]$Into, [string[]]$Members) {
    $code = Invoke-Tool $Tar (@("-xf", $Archive, "-C", $Into) + $Members)
    if ($code -ne 0) { throw "Could not unpack $Archive (tar code $code)" }
}

function Expand-Bz2([string]$Archive, [string]$Into, [string[]]$Members) {
    $code = Invoke-Tool $pythonExe (@((Join-Path $PSScriptRoot "unpack.py"), $Archive, $Into) + $Members)
    if ($code -ne 0) { throw "Could not unpack $Archive (code $code)" }
}

function Reset-Dir([string]$Path) {
    if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $Path | Out-Null
}

function Find-InstallDir {
    $drives = @([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq "Fixed" -and $_.IsReady })
    foreach ($d in $drives) {   # update an earlier install where it is
        $dir = Join-Path $d.Name "AI Movie Studio"
        if (Test-Path -LiteralPath (Join-Path $dir "start.bat")) { return $dir }
    }
    $system = $drives | Where-Object { $_.Name.TrimEnd("\") -eq $env:SystemDrive }
    $best = $drives | Sort-Object AvailableFreeSpace -Descending | Select-Object -First 1
    # Movies need room, so leave a nearly full system drive alone when another drive has more.
    $pick = if ($system -and $system.AvailableFreeSpace -gt 20GB) { $system } else { $best }
    return Join-Path $pick.Name "AI Movie Studio"
}

try {
    Write-Host "AI Movie Studio Khmer - installing" -ForegroundColor Green
    Write-Host "This downloads about 1.1 GB. Keep this window open until it says it is finished."

    if (-not [Environment]::Is64BitOperatingSystem -or -not (Test-Path $Curl) -or -not (Test-Path $Tar)) {
        Stop-Install "Windows 10 or 11 (64-bit) is required." "ត្រូវការ Windows 10 ឬ 11 (64-bit)។ សូម Update Windows រួចសាកម្ដងទៀត។"
    }
    if (-not $InstallDir) { $InstallDir = Find-InstallDir }
    Write-Host "Folder: $InstallDir"

    Step 1 "Preparing the folder"
    $pythonExe = Join-Path $InstallDir "python\python.exe"
    if (Get-Process -Name python -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $pythonExe }) {
        Stop-Install "The studio is running. Close its black window, then run INSTALL again." "កម្មវិធីកំពុងបើក។ សូមបិទផ្ទាំងខ្មៅ រួចចុច INSTALL ម្ដងទៀត។"
    }
    try { New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null } catch {
        Stop-Install "Could not create $InstallDir" "បង្កើតថត $InstallDir មិនបានទេ។ សូមផ្ញើរូបថតផ្ទាំងនេះមកក្រុម។"
    }
    $Tmp = Join-Path $InstallDir "download"
    $Models = Join-Path $InstallDir "models"
    New-Item -ItemType Directory -Force -Path $Tmp, $Models, (Join-Path $InstallDir "data") | Out-Null
    $ready = Join-Path $InstallDir "installed.txt"
    $free = (New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($InstallDir))).AvailableFreeSpace
    if (-not (Test-Path -LiteralPath $ready) -and $free -lt $NeedGB * 1GB) {
        Stop-Install "Not enough free space. $NeedGB GB is needed." "ទំហំទំនេរមិនគ្រប់ទេ។ ត្រូវការយ៉ាងតិច $NeedGB GB។ សូមលុបឯកសារខ្លះ រួចសាកម្ដងទៀត។"
    }

    Step 2 "Python and the studio's packages"
    $lock = Join-Path $PSScriptRoot "requirements.lock.txt"
    $pyDir = Join-Path $InstallDir "python"
    $pyMark = Join-Path $pyDir "ready.txt"
    $want = $Files.python.Sha + " " + (Get-FileHash -LiteralPath $lock -Algorithm SHA256).Hash
    if (-not (Test-Path -LiteralPath $pyMark) -or (Get-Content -LiteralPath $pyMark -Raw).Trim() -ne $want) {
        $pkg = Get-Download "python"
        $x = Join-Path $Tmp "python"
        Reset-Dir $x
        Expand-Tar $pkg $x @("tools")
        if (Test-Path -LiteralPath $pyDir) { Remove-Item -LiteralPath $pyDir -Recurse -Force }
        Move-Item -LiteralPath (Join-Path $x "tools") -Destination $pyDir
        $env:PYTHONHOME = $null; $env:PYTHONPATH = $null; $env:PYTHONNOUSERSITE = "1"; $env:PYTHONUTF8 = "1"
        $ok = $false
        for ($try = 1; $try -le 4 -and -not $ok; $try++) {
            $code = Invoke-Tool $pythonExe @("-m", "pip", "--isolated", "install", "--disable-pip-version-check", "--no-warn-script-location", "--only-binary", ":all:", "--retries", "10", "--timeout", "60", "-r", $lock)
            $ok = $code -eq 0
            if (-not $ok) { Start-Sleep -Seconds 5 }
        }
        if (-not $ok) { Stop-Install "Could not install the Python packages." "ទាញយកមិនបានទេ។ សូមពិនិត្យអ៊ីនធឺណិត រួចចុច INSTALL ម្ដងទៀត។" }
        Set-Content -LiteralPath $pyMark -Value $want -Encoding ASCII
    }

    Step 3 "FFmpeg (video tools)"
    $ffDir = Join-Path $InstallDir "ffmpeg"
    if (-not (Test-Path -LiteralPath (Join-Path $ffDir "ffprobe.exe"))) {
        $zip = Get-Download "ffmpeg"
        $x = Join-Path $Tmp "ffmpeg"
        Reset-Dir $x
        Expand-Tar $zip $x @("$FF/bin/ffmpeg.exe", "$FF/bin/ffprobe.exe", "$FF/LICENSE")
        New-Item -ItemType Directory -Force -Path $ffDir | Out-Null
        foreach ($f in "LICENSE", "bin\ffmpeg.exe", "bin\ffprobe.exe") { Move-Item -LiteralPath (Join-Path $x "$FF\$f") -Destination $ffDir -Force }
    }

    Step 4 "Speech models (the longest part, about 870 MB)"
    foreach ($m in @(@("vad", "silero_vad.onnx"), @("speaker", "campplus_spk.onnx"))) {
        $dest = Join-Path $Models $m[1]
        if (-not (Test-Path -LiteralPath $dest)) { Move-Item -LiteralPath (Get-Download $m[0]) -Destination $dest }
    }
    foreach ($m in @(
            @{ Name = "sensevoice"; From = $SenseVoiceInt8; To = $SenseVoice; Files = "model.int8.onnx", "tokens.txt", "LICENSE" },
            @{ Name = "spleeter"; From = $Spleeter; To = $Spleeter; Files = "vocals.fp16.onnx", "accompaniment.fp16.onnx" },
            @{ Name = "whisper"; From = $Whisper; To = $Whisper; Files = "small-encoder.int8.onnx", "small-decoder.int8.onnx", "small-tokens.txt" })) {
        $dest = Join-Path $Models $m.To
        if (Test-Path -LiteralPath $dest) { continue }
        $archive = Get-Download $m.Name
        Write-Host "  Unpacking, please wait (up to a few minutes)..."
        $x = Join-Path $Tmp $m.Name
        Reset-Dir $x
        $from = $m.From
        Expand-Bz2 $archive $x @($m.Files | ForEach-Object { "$from/$_" })
        Move-Item -LiteralPath (Join-Path $x $from) -Destination $dest   # moved last, so a half-unpacked model is never used
        Remove-Item -LiteralPath $archive -Force
    }

    Step 5 "The studio"
    $app = Join-Path $InstallDir "app"
    $new = Join-Path $InstallDir "app.new"
    if (Test-Path -LiteralPath $new) { Remove-Item -LiteralPath $new -Recurse -Force }
    Copy-Item -LiteralPath (Join-Path $Package "app") -Destination $new -Recurse
    if (Test-Path -LiteralPath $app) { Remove-Item -LiteralPath $app -Recurse -Force }
    Move-Item -LiteralPath $new -Destination $app
    $start = Join-Path $InstallDir "start.bat"
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "start.bat") -Destination $start -Force
    # Built in the install folder and then copied: WScript.Shell cannot save into a folder with Khmer letters.
    $link = Join-Path $InstallDir "AI Movie Studio.lnk"
    $s = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
    $s.TargetPath = $start
    $s.WorkingDirectory = $InstallDir
    $s.IconLocation = "$Sys\imageres.dll,18"
    $s.Save()
    foreach ($place in "Desktop", "Programs") {
        try { Copy-Item -LiteralPath $link -Destination ([Environment]::GetFolderPath($place)) -Force } catch { Write-Host "  No shortcut in ${place}: $_" }
    }

    Step 6 "Checking"
    Push-Location $app
    try { $code = Invoke-Tool $pythonExe @("-c", "import sherpa_onnx, soundfile, numpy, edge_tts, uvicorn, backend.app.config") } finally { Pop-Location }
    if ($code -ne 0) { throw "The studio's packages do not load on this computer (code $code)" }
    $code = Invoke-Tool (Join-Path $ffDir "ffmpeg.exe") @("-v", "error", "-f", "lavfi", "-i", "testsrc=d=0.2", "-c:v", "libx264", "-f", "null", "-")
    if ($code -ne 0) { throw "FFmpeg does not run on this computer (code $code)" }
    Remove-Item -LiteralPath $Tmp -Recurse -Force
    Set-Content -LiteralPath $ready -Value (Get-Date -Format s) -Encoding ASCII

    Write-Host ""
    Write-Host "Finished. Open 'AI Movie Studio' on the Desktop." -ForegroundColor Green
    Show-Box "ដំឡើងរួចរាល់ហើយ!`n`nលើកក្រោយ សូមចុចពីរដងលើ `"AI Movie Studio`" នៅលើ Desktop។`nពេលកំពុងប្រើ កុំបិទផ្ទាំងខ្មៅ។`n`nចុច OK ដើម្បីបើកកម្មវិធី។" "Information"
    if (-not $Quiet) { Start-Process -FilePath $start -WorkingDirectory $InstallDir }
    exit 0
} catch {
    Write-Host ""
    Write-Host "NOT FINISHED: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host $_.InvocationInfo.PositionMessage
    $khmer = $_.Exception.Data["khmer"]
    if (-not $khmer) { $khmer = "ដំឡើងមិនបានជោគជ័យទេ។ សូមចុច INSTALL ម្ដងទៀត។ បើនៅតែមិនបាន សូមថតរូបផ្ទាំងនេះ ហើយផ្ញើមកក្រុម។" }
    Show-Box "$khmer`n`n$($_.Exception.Message)" "Error"
    if (-not $Quiet) { Read-Host "Press Enter to close" }
    exit 1
}

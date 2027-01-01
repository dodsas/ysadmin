# ysadmin Claude agent (Windows PowerShell 5.1+, no admin rights needed).
# Reports the open Claude Code Remote Control sessions of this PC to ysadmin and
# opens / closes sessions on request. It connects out only; no port is opened.
# It starts at every Windows logon of this user (HKCU Run) and reconnects by itself.
# "open" and "chat" work only in folders already trusted in Claude Code, "close" works only on sessions this agent opened.
# "chat" starts Claude Code in stream mode and relays the conversation: what is typed in ysadmin goes to Claude,
# what Claude prints goes to ysadmin. Tool use still needs the approval Claude Code asks for (answered in ysadmin).
# A conversation survives a restart of the PC: its relay keeps the Claude session id in chat-<id>.json, and when ysadmin
# asks for that conversation again the agent starts a new relay with "claude --resume <session id>".
# The agent itself runs no commands from ysadmin, and it removes itself when the PC is deleted in ysadmin.
# Keep this file ASCII: PowerShell 5.1 reads files without a BOM in the system code page.
#   install   : -Install -Server https://... -Code yse_...   (done by the downloaded setup file)
#   uninstall : -Uninstall
#   -Chat <id> : relay of one conversation (started by the agent itself)
param([switch]$Install, [switch]$Uninstall, [switch]$Run, [switch]$NoAutostart, [string]$Server, [string]$Code, [string]$Chat,
      [string]$Dir = (Join-Path $env:LOCALAPPDATA 'ysadmin-claude-agent'))

$AgentVersion = 3
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$RunName = 'YsadminClaudeAgent'
if ($Run -or $Chat) { $Dir = $PSScriptRoot }   # keeps the autostart entry short (Windows allows 260 characters)
$Script = Join-Path $Dir 'claude-agent.ps1'
$ConfigFile = Join-Path $Dir 'config.json'
$PidFile = Join-Path $Dir 'agent.pid'
$OpenedFile = Join-Path $Dir 'opened.json'
$LogFile = Join-Path $Dir 'agent.log'
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$SessionId = '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'   # Claude Code session id
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Write-Log([string]$Text) {
    try {
        if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 512KB) { Move-Item $LogFile "$LogFile.old" -Force }
        [IO.File]::AppendAllText($LogFile, "$(Get-Date -Format s) $Text`r`n", $Utf8)
    } catch {}
}

function Stop-Agent {
    if (-not (Test-Path $PidFile)) { return }
    $id = [int](Get-Content $PidFile -Raw)
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
    if ($p -and $p.CommandLine -like '*claude-agent.ps1*' -and $id -ne $PID) { Stop-Process -Id $id -Force }
    Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
}

function Find-Claude {
    $c = Get-Command claude -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return $c.Source }
    $f = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
    if (Test-Path $f) { return $f }
    return $null
}

function Get-ClaudeDir { if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' } }

# Folders where the user already accepted Claude Code's trust question.
$script:FolderCache = @(); $script:FolderStamp = $null
function Get-TrustedFolders {
    $f = if ($env:CLAUDE_CONFIG_DIR) { Join-Path $env:CLAUDE_CONFIG_DIR '.claude.json' } else { Join-Path $env:USERPROFILE '.claude.json' }
    if (-not (Test-Path $f)) { return @() }
    $stamp = (Get-Item $f).LastWriteTimeUtc
    if ($stamp -ne $script:FolderStamp) {
        # ConvertFrom-Json fails when keys differ only by case (C:/ and c:/), so use the .NET parser.
        Add-Type -AssemblyName System.Web.Extensions
        $js = New-Object System.Web.Script.Serialization.JavaScriptSerializer
        $js.MaxJsonLength = [int]::MaxValue
        $projects = $js.DeserializeObject([IO.File]::ReadAllText($f, $Utf8))['projects']
        $seen = @{}; $list = @()
        if ($projects) {
            foreach ($k in $projects.Keys) {
                $v = $projects[$k]
                if (-not ($v.ContainsKey('hasTrustDialogAccepted') -and $v['hasTrustDialogAccepted'])) { continue }
                $path = $k.Replace('/', '\')
                if ($path.Length -gt 3) { $path = $path.TrimEnd('\') }
                if ($seen.ContainsKey($path.ToLower())) { continue }
                $seen[$path.ToLower()] = $true
                $list += $path
            }
        }
        $script:FolderCache = $list; $script:FolderStamp = $stamp
    }
    return @($script:FolderCache | Where-Object { Test-Path -LiteralPath $_ -PathType Container } | Sort-Object)
}

function Get-StartMs($Process) { [long](($Process.StartTime.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds) }

# Sessions opened by this agent: @{ pid; start }
function Read-Opened {
    if (-not (Test-Path $OpenedFile)) { return @() }
    try { return @([IO.File]::ReadAllText($OpenedFile, $Utf8) | ConvertFrom-Json | ForEach-Object { $_ }) } catch { return @() }
}
function Get-OwnProcess([int]$Id) {
    $o = Read-Opened | Where-Object { $_.pid -eq $Id } | Select-Object -First 1
    if (-not $o) { return $null }
    $p = Get-Process -Id $Id -ErrorAction SilentlyContinue
    if ($p -and [Math]::Abs((Get-StartMs $p) - [long]$o.start) -lt 2000) { return $p }
    return $null
}
function Add-Opened($Process) {
    $keep = @(Read-Opened | Where-Object { Get-OwnProcess $_.pid })
    $keep += [pscustomobject]@{ pid = $Process.Id; start = (Get-StartMs $Process) }
    [IO.File]::WriteAllText($OpenedFile, (ConvertTo-Json @($keep) -Compress), $Utf8)
}

function Read-SessionFile([string]$Path) {
    try { return [IO.File]::ReadAllText($Path, $Utf8) | ConvertFrom-Json } catch { return $null }
}

function Get-Sessions {
    $out = @()
    foreach ($f in @(Get-ChildItem (Join-Path (Get-ClaudeDir) 'sessions') -Filter '*.json' -ErrorAction SilentlyContinue)) {
        $j = Read-SessionFile $f.FullName
        if (-not $j -or -not $j.bridgeSessionId) { continue }
        # A killed session leaves its file behind: the process must be alive and older than the record.
        $p = Get-Process -Id $j.pid -ErrorAction SilentlyContinue
        if (-not $p -or @('claude', 'node') -notcontains $p.ProcessName) { continue }
        try { if ((Get-StartMs $p) -gt [long]$j.startedAt + 5000) { continue } } catch {}
        $name = if ($j.nameSource -eq 'user') { [string]$j.name } else { Split-Path $j.cwd -Leaf }
        $out += @{ id = [string]$j.bridgeSessionId; name = $name; folder = [string]$j.cwd; status = [string]$j.status
                   startedAt = $j.startedAt; updatedAt = $j.updatedAt; closable = [bool](Get-OwnProcess $j.pid) }
    }
    return $out
}

function Open-Session($Cmd) {
    $claude = Find-Claude
    if (-not $claude) { throw 'claude was not found on this PC.' }
    $folder = @(Get-TrustedFolders) | Where-Object { $_ -eq $Cmd.folder } | Select-Object -First 1
    if (-not $folder) { throw 'This folder is not trusted in Claude Code.' }
    $name = ([string]$Cmd.name -replace '["\\\x00-\x1f]', '').TrimStart('-').Trim()
    if (-not $name) { throw 'Empty session name.' }
    if ($claude -notlike '*.exe') { $name = $name -replace '[&|<>^%!()]', ' ' }   # .cmd shims go through cmd.exe
    # A hidden console (not redirected output) so that the interactive session has a terminal.
    $p = Start-Process $claude -ArgumentList "--remote-control `"$name`" --name `"$name`"" -WorkingDirectory $folder -WindowStyle Hidden -PassThru
    $null = $p.Handle
    $dir = Join-Path (Get-ClaudeDir) 'sessions'
    $limit = (Get-Date).AddSeconds(35)
    while ((Get-Date) -lt $limit) {
        Start-Sleep -Milliseconds 400
        if ($p.HasExited) { throw "claude exited with code $($p.ExitCode). Run 'claude --remote-control' in this folder on the PC to see why." }
        $ids = @($p.Id)
        if ($claude -notlike '*.exe') { $ids = @(Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='claude.exe'" | Where-Object { $_.ParentProcessId -eq $p.Id } | ForEach-Object { $_.ProcessId }) }
        foreach ($id in $ids) {
            $f = Join-Path $dir "$id.json"
            if (-not (Test-Path $f)) { continue }
            $j = Read-SessionFile $f
            if ($j -and $j.bridgeSessionId -and [long]$j.startedAt -ge (Get-StartMs $p) - 1000) {
                Add-Opened (Get-Process -Id $id)
                return [string]$j.bridgeSessionId
            }
        }
    }
    & taskkill.exe /PID $p.Id /T /F 2>&1 | Out-Null
    throw "Remote Control did not start. Run 'claude --remote-control' once in this folder on the PC and answer its questions."
}

function Close-Session($Cmd) {
    foreach ($f in @(Get-ChildItem (Join-Path (Get-ClaudeDir) 'sessions') -Filter '*.json' -ErrorAction SilentlyContinue)) {
        $j = Read-SessionFile $f.FullName
        if (-not $j -or $j.bridgeSessionId -ne $Cmd.sessionId) { continue }
        if (-not (Get-OwnProcess $j.pid)) { continue }
        $ErrorActionPreference = 'Continue'
        & taskkill.exe /PID $j.pid /T /F 2>&1 | Out-Null
        return
    }
    throw 'This session was not opened from ysadmin, or is already closed.'
}

function Get-Secret($Config) {
    return (New-Object Management.Automation.PSCredential('x', (ConvertTo-SecureString $Config.token))).GetNetworkCredential().Password
}

function Get-Relays([string]$Id) {
    $mark = if ($Id) { "* -Chat $Id*" } else { '* -Chat *' }
    return @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*claude-agent.ps1*' -and $_.CommandLine -like $mark })
}

# chat-<id>.json: @{ name; folder; session }. "session" is written by the relay once Claude tells its session id.
function Read-ChatInfo([string]$Id) {
    try { return [IO.File]::ReadAllText((Join-Path $Dir "chat-$Id.json"), $Utf8) | ConvertFrom-Json } catch { return $null }
}

# Conversations run in their own hidden process each, so that the agent keeps answering ysadmin meanwhile.
# With "resume" the conversation must be one this PC already had: its relay is started again (after a restart of the PC)
# and Claude continues the saved session. Returns 'started', or 'running' when the relay is still alive.
function Start-Chat($Cmd) {
    $id = [string]$Cmd.chatId
    if ($id -notmatch '^[0-9a-f]{16}$') { throw 'Bad chat id.' }
    if (-not (Find-Claude)) { throw 'claude was not found on this PC.' }
    $file = Join-Path $Dir "chat-$id.json"
    if ($Cmd.resume) {
        if (@(Get-Relays $id).Count) { return 'running' }
        $info = Read-ChatInfo $id
        if (-not $info -or [string]$info.session -notmatch $SessionId) { throw 'No saved session for this chat on this PC.' }
        if (@(Get-TrustedFolders) -notcontains [string]$info.folder) { throw 'This folder is not trusted in Claude Code.' }
    } else {
        $folder = @(Get-TrustedFolders) | Where-Object { $_ -eq $Cmd.folder } | Select-Object -First 1
        if (-not $folder) { throw 'This folder is not trusted in Claude Code.' }
        [IO.File]::WriteAllText($file, (ConvertTo-Json @{ name = [string]$Cmd.name; folder = $folder } -Compress), $Utf8)
    }
    Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Script`" -Chat $id" -WindowStyle Hidden
    return 'started'
}

function Stop-Relays {
    $ErrorActionPreference = 'Continue'
    foreach ($p in (Get-Relays '')) { & taskkill.exe /PID $p.ProcessId /T /F 2>&1 | Out-Null }
}

function Read-Reply($Task) {
    if ($Task.IsFaulted -or $Task.IsCanceled) { return @{ code = 0 } }
    try {
        $resp = $Task.Result
        $code = [int]$resp.StatusCode
        $body = $null
        if ($code -eq 200) { $body = $resp.Content.ReadAsStringAsync().Result | ConvertFrom-Json }
        return @{ code = $code; body = $body }
    } catch { return @{ code = 0 } }
}

# One conversation: Claude Code in stream mode. Its output lines go up to ysadmin, input lines come down.
function Start-Relay([string]$Id) {
    if ($Id -notmatch '^[0-9a-f]{16}$') { throw 'Bad chat id.' }
    $file = Join-Path $Dir "chat-$Id.json"
    $info = [IO.File]::ReadAllText($file, $Utf8) | ConvertFrom-Json
    $config = [IO.File]::ReadAllText($ConfigFile, $Utf8) | ConvertFrom-Json
    $secret = Get-Secret $config
    $claude = Find-Claude
    if (-not $claude) { throw 'claude was not found on this PC.' }
    Add-Type -AssemblyName System.Net.Http

    # Permission questions come out as lines too (--permission-prompt-tool stdio) and are answered in ysadmin.
    $cli = '-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio --disallowedTools AskUserQuestion'
    # A conversation this PC already had (the relay died with a restart of the PC) goes on in its saved session.
    $session = ''
    if ([string]$info.session -match $SessionId) { $session = [string]$info.session; $cli += " --resume $session" }
    $psi = New-Object Diagnostics.ProcessStartInfo
    if ($claude -like '*.exe') { $psi.FileName = $claude; $psi.Arguments = $cli }
    else { $psi.FileName = $env:ComSpec; $psi.Arguments = "/d /s /c `"`"$claude`" $cli`"" }   # .cmd shim
    $psi.WorkingDirectory = [string]$info.folder
    $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = $Utf8; $psi.StandardErrorEncoding = $Utf8
    $proc = [Diagnostics.Process]::Start($psi)
    Write-Log "chat $Id started pid=$($proc.Id) resume=$session"

    $http = New-Object Net.Http.HttpClient
    $http.Timeout = [TimeSpan]::FromSeconds(60)
    $http.DefaultRequestHeaders.Authorization = New-Object Net.Http.Headers.AuthenticationHeaderValue('Bearer', $secret)
    $base = "$($config.server)/api/claude-agent/chat/$Id"
    $lines = New-Object 'System.Collections.Generic.List[string]'   # not yet confirmed by ysadmin
    $acked = 0; $after = ''; $outTask = $null; $inTask = $null
    $outAt = [datetime]::MinValue; $inAt = [datetime]::MinValue
    $readOut = $proc.StandardOutput.ReadLineAsync(); $readErr = $proc.StandardError.ReadLineAsync()
    $exitAt = $null; $stop = $false; $ended = $false
    try {
        while (-not $stop) {
            $busy = $false
            for ($i = 0; $i -lt 200 -and $readOut -and $readOut.IsCompleted; $i++) {
                $l = $null
                if (-not $readOut.IsFaulted) { $l = $readOut.Result }
                if ($null -eq $l) { $readOut = $null; break }
                # Claude tells its session id at the start of every turn. Keep it for "resume".
                if ($l -match '^\{"type":"(system|result)"' -and $l -match '"session_id":"([0-9a-f-]{36})"' -and $Matches[1] -ne $session) {
                    $session = $Matches[1]
                    try { [IO.File]::WriteAllText($file, (ConvertTo-Json @{ name = [string]$info.name; folder = [string]$info.folder; session = $session } -Compress), $Utf8) } catch {}
                }
                if ($l.Length -gt 1000000) { $l = '{"type":"relay","event":"oversize"}' }
                if ($l) { $lines.Add($l) }
                $readOut = $proc.StandardOutput.ReadLineAsync(); $busy = $true
            }
            for ($i = 0; $i -lt 50 -and $readErr -and $readErr.IsCompleted; $i++) {
                $l = $null
                if (-not $readErr.IsFaulted) { $l = $readErr.Result }
                if ($null -eq $l) { $readErr = $null; break }
                if ($l.Trim()) {
                    if ($l.Length -gt 4000) { $l = $l.Substring(0, 4000) }
                    $lines.Add('{"type":"stderr","text":' + (ConvertTo-Json ([string]$l) -Compress) + '}')
                }
                $readErr = $proc.StandardError.ReadLineAsync(); $busy = $true
            }
            if (-not $exitAt -and -not $readOut -and $proc.HasExited) {
                $lines.Add('{"type":"relay","event":"exit","code":' + [int]$proc.ExitCode + '}')
                $exitAt = Get-Date
            }

            $now = Get-Date
            if (-not $outTask -and $lines.Count -gt 0 -and $now -ge $outAt) {
                $n = 0; $size = 0
                while ($n -lt $lines.Count -and $n -lt 500 -and $size -lt 900000) { $size += $lines[$n].Length; $n++ }
                $body = [string]::Join("`n", $lines.GetRange(0, $n).ToArray())
                $outTask = $http.PostAsync("$base/out?from=$acked", (New-Object Net.Http.StringContent($body, $Utf8, 'application/x-ndjson')))
            }
            if ($outTask -and $outTask.IsCompleted) {
                $r = Read-Reply $outTask; $outTask = $null; $busy = $true
                if ($r.code -eq 200) {
                    $next = [int]$r.body.next
                    $lines.RemoveRange(0, [Math]::Max(0, [Math]::Min($lines.Count, $next - $acked)))
                    $acked = $next
                    if ($r.body.close) { $stop = $true }
                } elseif ($r.code -eq 401) { $stop = $true }
                else { $outAt = $now.AddSeconds(3) }
            }

            if (-not $inTask -and -not $exitAt -and $now -ge $inAt) {
                $json = ConvertTo-Json @{ after = $after; name = [string]$info.name; folder = [string]$info.folder } -Compress
                $inTask = $http.PostAsync("$base/in", (New-Object Net.Http.StringContent($json, $Utf8, 'application/json')))
            }
            if ($inTask -and $inTask.IsCompleted) {
                $r = Read-Reply $inTask; $inTask = $null; $busy = $true
                if ($r.code -eq 200) {
                    foreach ($x in @($r.body.stdin)) {
                        if (-not $x) { continue }
                        if (-not $proc.HasExited) {
                            $b = $Utf8.GetBytes([string]$x.line + "`n")
                            $proc.StandardInput.BaseStream.Write($b, 0, $b.Length)
                            $proc.StandardInput.BaseStream.Flush()
                        }
                        $after = [string]$x.n
                    }
                    if ($r.body.close) { $stop = $true }
                } elseif ($r.code -eq 401) { $stop = $true }
                else { $inAt = $now.AddSeconds(5) }
            }

            # Claude ended by itself: leave once ysadmin has everything (or after 10 minutes of trying).
            if ($exitAt -and -not $outTask -and ($lines.Count -eq 0 -or $now -gt $exitAt.AddMinutes(10))) { $stop = $true }
            if (-not $busy) { Start-Sleep -Milliseconds 40 }
        }
        $ended = $true
    } finally {
        if (-not $proc.HasExited) { $ErrorActionPreference = 'Continue'; & taskkill.exe /PID $proc.Id /T /F 2>&1 | Out-Null }
        # Closed in ysadmin or ended by Claude: forget it. After a failure the file stays, so that the conversation can be resumed.
        if ($ended) { Remove-Item $file -Force -ErrorAction SilentlyContinue }
        Write-Log "chat $Id ended"
    }
}

function Invoke-Poll($Config, [string]$Secret, $Body) {
    $bytes = $Utf8.GetBytes((ConvertTo-Json $Body -Depth 6 -Compress))
    return Invoke-RestMethod -Method Post -Uri "$($Config.server)/api/claude-agent/poll" -Headers @{ Authorization = "Bearer $Secret" } `
        -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 60
}

# One id per PC and Windows user, so that installing again does not add a second entry.
function Get-MachineId {
    $guid = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Cryptography').MachineGuid
    $sha = [Security.Cryptography.SHA256]::Create()
    return -join ($sha.ComputeHash($Utf8.GetBytes("ysadmin|$guid|$env:USERDOMAIN\$env:USERNAME".ToLower())) | ForEach-Object { $_.ToString('x2') })
}

function Remove-Agent {
    if ((Get-ItemProperty $RunKey -Name $RunName -ErrorAction SilentlyContinue).$RunName -like "*$Dir*") { Remove-ItemProperty $RunKey -Name $RunName }
    Remove-Item (Join-Path $Dir 'chat-*.json') -Force -ErrorAction SilentlyContinue
    foreach ($f in $PidFile, $ConfigFile, $OpenedFile, $LogFile, "$LogFile.old", $Script) { Remove-Item $f -Force -ErrorAction SilentlyContinue }
    if ((Test-Path $Dir) -and -not (Get-ChildItem $Dir -Force)) { Remove-Item $Dir -Force -ErrorAction SilentlyContinue }
}

function Start-Loop {
    [IO.File]::WriteAllText($PidFile, "$PID")
    $config = [IO.File]::ReadAllText($ConfigFile, $Utf8) | ConvertFrom-Json
    $secret = Get-Secret $config
    $claude = Find-Claude
    $version = ''
    if ($claude) { try { $version = [string](& $claude --version 2>$null | Select-Object -First 1) } catch {} }
    Write-Log "started v$AgentVersion pid=$PID claude=$claude $version"
    # Conversations that ysadmin dropped long ago (it keeps an unreachable one for a week) leave their file behind.
    foreach ($f in @(Get-ChildItem $Dir -Filter 'chat-*.json' -ErrorAction SilentlyContinue)) {
        if ($f.LastWriteTime -lt (Get-Date).AddDays(-30) -and -not @(Get-Relays $f.BaseName.Substring(5)).Count) { Remove-Item $f.FullName -Force -ErrorAction SilentlyContinue }
    }
    $results = @(); $wait = 5; $failed = $false
    while ($true) {
        try {
            $body = @{ version = $AgentVersion; hostname = $env:COMPUTERNAME; claudeVersion = $version
                       sessions = @(Get-Sessions); folders = @(Get-TrustedFolders); results = @($results) }
            $reply = Invoke-Poll $config $secret $body
            $results = @()
            if ($failed) { Write-Log 'connected again'; $failed = $false }
            $wait = 5
        } catch {
            $code = 0
            if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
            if (-not $failed) { Write-Log "poll failed ($code): $($_.Exception.Message)"; $failed = $true }
            if ($code -eq 401) { $wait = 60 }
            Start-Sleep -Seconds $wait
            $wait = [Math]::Min($wait * 2, 60)
            continue
        }
        foreach ($cmd in @($reply.commands)) {
            if (-not $cmd) { continue }
            try {
                $r = @{ id = $cmd.id; ok = $true }
                if ($cmd.type -eq 'open') { $r.sessionId = Open-Session $cmd }
                elseif ($cmd.type -eq 'close') { Close-Session $cmd }
                elseif ($cmd.type -eq 'chat') { $r.state = Start-Chat $cmd }
                elseif ($cmd.type -eq 'uninstall') { Stop-Relays; Remove-Agent; exit }
                else { throw "Unknown command: $($cmd.type)" }
            } catch { $r = @{ id = $cmd.id; ok = $false; error = $_.Exception.Message } }
            Write-Log "$($cmd.type) ok=$($r.ok) $($r.sessionId)$($r.state)$($r.error)"
            $results += $r
        }
    }
}

if ($Uninstall) {
    Stop-Agent
    Stop-Relays
    Remove-Agent
    Write-Host 'Removed. Sessions that are still open keep running until you close them.'
} elseif ($Install) {
    if ($Server -notmatch '^https://' -and $Server -notmatch '^http://(127\.0\.0\.1|localhost)[:/]?') { throw 'Server must be an https address.' }
    if ($Code -notmatch '^yse_[\w-]+$') { throw 'Bad install code.' }
    $body = $Utf8.GetBytes((ConvertTo-Json @{ code = $Code; hostname = $env:COMPUTERNAME; machineId = (Get-MachineId) }))
    try {
        $reply = Invoke-RestMethod -Method Post -Uri "$($Server.TrimEnd('/'))/api/claude-agent/enroll" -ContentType 'application/json; charset=utf-8' -Body $body -TimeoutSec 30
    } catch {
        $why = $_.Exception.Message
        if ($_.ErrorDetails.Message) { try { $why = ($_.ErrorDetails.Message | ConvertFrom-Json).error } catch {} }
        Write-Host $why -ForegroundColor Red
        exit 1
    }
    New-Item -ItemType Directory -Force $Dir | Out-Null
    Stop-Agent
    Stop-Relays   # their token is no longer valid
    if ($PSCommandPath -ne $Script) { Copy-Item -LiteralPath $PSCommandPath $Script -Force }
    # The token is encrypted for this Windows user (DPAPI).
    $enc = ConvertTo-SecureString $reply.token -AsPlainText -Force | ConvertFrom-SecureString
    [IO.File]::WriteAllText($ConfigFile, (ConvertTo-Json @{ server = $Server.TrimEnd('/'); token = $enc }), $Utf8)
    $arg = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Script`" -Run"
    if (-not $NoAutostart) { Set-ItemProperty $RunKey -Name $RunName -Value "powershell.exe $arg" }
    Start-Process powershell.exe -ArgumentList $arg -WindowStyle Hidden
    if (-not (Find-Claude)) { Write-Warning 'Claude Code was not found. Install it and log in, then this PC can open sessions.' }
    Write-Host $reply.message -ForegroundColor Green
} elseif ($Chat) {
    try { Start-Relay $Chat } catch { Write-Log "chat $Chat failed: $($_.Exception.Message)" }
} elseif ($Run) {
    $created = $false
    $mutex = New-Object Threading.Mutex($true, 'Local\YsadminClaudeAgent', [ref]$created)
    if (-not $created) { Write-Log 'already running'; exit }
    while (Test-Path $ConfigFile) {
        try { Start-Loop } catch { Write-Log "stopped: $($_.Exception.Message)" }
        Start-Sleep -Seconds 30
    }
} else {
    Write-Host 'Use -Install -Server <url> -Code <code>, or -Uninstall.'
}

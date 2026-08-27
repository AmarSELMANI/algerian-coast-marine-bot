<#
.SYNOPSIS
    Pushes the built workflows into an n8n instance via its public REST API.

.DESCRIPTION
    Reads N8N_API_URL and N8N_API_KEY from the .env file in the repository root.
    The key is held in a local variable, sent as a request header, and never
    written to the console, to a log, or to any file. .env is gitignored.

    The script is idempotent: a workflow whose name already exists is updated in
    place rather than duplicated, so it is safe to re-run after every change.

    It also resolves the cross-references between workflows automatically -
    Workflow B's id is substituted into A and C, and the error workflow's id
    into all three - so no placeholder has to be edited by hand.

    Credentials are NOT pushed. Create those in the n8n UI (they are secrets and
    have no business travelling through a script), then either select them in
    the handful of nodes that need one, or pass -CredentialMap.

.PARAMETER Activate
    Activate workflows A and C after pushing. Off by default: activating A
    registers the Telegram webhook, which starts taking live traffic.

.PARAMETER CredentialMap
    Optional hashtable of placeholder -> real credential id, e.g.
      -CredentialMap @{
        REPLACE_WITH_POSTGRES_CREDENTIAL_ID = 'aBc123'
        REPLACE_WITH_TELEGRAM_CREDENTIAL_ID = 'dEf456'
        REPLACE_WITH_GEMINI_CREDENTIAL_ID   = 'gHi789'
        REPLACE_WITH_ADMIN_CHAT_ID          = '123456789'
      }
    Credential ids are not secrets - they are visible in the n8n URL bar.

.EXAMPLE
    npm run build
    .\scripts\push-workflows.ps1
    .\scripts\push-workflows.ps1 -Activate
#>
[CmdletBinding()]
param(
    [switch]$Activate,
    [hashtable]$CredentialMap = @{},
    [string]$EnvFile = (Join-Path $PSScriptRoot '..\.env')
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# --- Load configuration -----------------------------------------------------
if (-not (Test-Path $EnvFile)) {
    Write-Error "No .env file found at $EnvFile. Copy .env.example to .env and fill in N8N_API_URL and N8N_API_KEY."
}

$config = @{}
foreach ($line in Get-Content $EnvFile) {
    if ($line -match '^\s*#' -or $line -notmatch '=') { continue }
    $key, $value = $line -split '=', 2
    $config[$key.Trim()] = $value.Trim().Trim('"').Trim("'")
}

$baseUrl = $config['N8N_API_URL']
$apiKey = $config['N8N_API_KEY']

if ([string]::IsNullOrWhiteSpace($baseUrl)) { Write-Error 'N8N_API_URL is not set in .env' }
if ([string]::IsNullOrWhiteSpace($apiKey)) { Write-Error 'N8N_API_KEY is not set in .env' }

$baseUrl = $baseUrl.TrimEnd('/')
$api = "$baseUrl/api/v1"

# Deliberately reports only the length, never any part of the key itself.
Write-Host "n8n instance : $baseUrl"
Write-Host "API key      : loaded from .env ($($apiKey.Length) chars, not displayed)"
Write-Host ''

$headers = @{
    'X-N8N-API-KEY' = $apiKey
    'Accept'        = 'application/json'
}

function Invoke-N8n {
    param(
        [Parameter(Mandatory)][string]$Method,
        [Parameter(Mandatory)][string]$Path,
        $Body
    )

    $uri = "$api$Path"
    try {
        if ($null -ne $Body) {
            $json = $Body | ConvertTo-Json -Depth 100 -Compress
            # UTF-8 bytes, not a string: the workflows contain accented French
            # and emoji, which Windows PowerShell would otherwise mangle.
            $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
            return Invoke-RestMethod -Method $Method -Uri $uri -Headers $headers `
                -ContentType 'application/json; charset=utf-8' -Body $bytes
        }
        return Invoke-RestMethod -Method $Method -Uri $uri -Headers $headers
    }
    catch {
        $status = $null
        if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }

        $detail = ''
        try {
            $stream = $_.Exception.Response.GetResponseStream()
            $reader = New-Object System.IO.StreamReader($stream)
            $detail = $reader.ReadToEnd()
        } catch { }

        if ($status -eq 401) {
            Write-Error "n8n rejected the API key (401). Regenerate it under Settings -> n8n API and update .env."
        }
        elseif ($status -eq 404 -and $Path -eq '/workflows') {
            Write-Error "The public API is not enabled on this instance (404). It is unavailable on some plans - import workflows/dist/*.json manually instead."
        }
        # The message is safe to print: request headers are not echoed back.
        Write-Error "n8n API $Method $Path failed$(if ($status) { " with HTTP $status" }). $detail"
    }
}

# --- Read the built workflows ----------------------------------------------
$distDir = Join-Path $PSScriptRoot '..\workflows\dist'
if (-not (Test-Path $distDir)) {
    Write-Error "workflows/dist not found. Run 'npm run build' first."
}

# E before B, B before A and C: each depends on the ids of the ones above it.
$order = @(
    @{ File = 'E-error-handler.json';           Key = 'E'; Activate = $false },
    @{ File = 'B-generate-marine-report.json';  Key = 'B'; Activate = $false },
    @{ File = 'A-telegram-router.json';         Key = 'A'; Activate = $true  },
    @{ File = 'C-daily-broadcast.json';         Key = 'C'; Activate = $true  }
)

Write-Host 'Fetching existing workflows...'
$existing = @{}
foreach ($wf in (Invoke-N8n -Method GET -Path '/workflows?limit=250').data) {
    $existing[$wf.name] = $wf.id
}
Write-Host "  $($existing.Count) workflow(s) already on the instance"
Write-Host ''

$pushed = @{}

foreach ($entry in $order) {
    $path = Join-Path $distDir $entry.File
    if (-not (Test-Path $path)) { Write-Error "Missing $($entry.File) - run 'npm run build'." }

    $raw = Get-Content $path -Raw -Encoding UTF8

    # Substitute the ids of workflows already pushed in this run, plus any
    # credential ids supplied by the caller.
    $substitutions = @{}
    if ($pushed.ContainsKey('E')) { $substitutions['REPLACE_WITH_ERROR_WORKFLOW_ID'] = $pushed['E'] }
    if ($pushed.ContainsKey('B')) { $substitutions['REPLACE_WITH_WORKFLOW_B_ID'] = $pushed['B'] }
    foreach ($k in $CredentialMap.Keys) { $substitutions[$k] = $CredentialMap[$k] }

    foreach ($placeholder in $substitutions.Keys) {
        $raw = $raw.Replace($placeholder, [string]$substitutions[$placeholder])
    }

    $workflow = $raw | ConvertFrom-Json

    # The public API accepts only these fields on create/update; anything else
    # is rejected outright.
    $payload = [ordered]@{
        name        = $workflow.name
        nodes       = $workflow.nodes
        connections = $workflow.connections
        settings    = $workflow.settings
    }

    if ($existing.ContainsKey($workflow.name)) {
        $id = $existing[$workflow.name]
        $result = Invoke-N8n -Method PUT -Path "/workflows/$id" -Body $payload
        $verb = 'updated'
    }
    else {
        $result = Invoke-N8n -Method POST -Path '/workflows' -Body $payload
        $verb = 'created'
    }

    $pushed[$entry.Key] = $result.id
    Write-Host ("  {0,-9} {1,-40} id={2}" -f $verb, $workflow.name, $result.id)

    if ($Activate -and $entry.Activate) {
        try {
            Invoke-N8n -Method POST -Path "/workflows/$($result.id)/activate" | Out-Null
            Write-Host ("            -> activated")
        }
        catch {
            Write-Warning "Could not activate '$($workflow.name)'. Usually this means a credential is not yet selected on one of its nodes."
        }
    }
}

Write-Host ''
Write-Host 'Done.'
Write-Host ''

$remaining = @()
foreach ($entry in $order) {
    $content = Get-Content (Join-Path $distDir $entry.File) -Raw -Encoding UTF8
    foreach ($m in [regex]::Matches($content, 'REPLACE_WITH_[A-Z_]+')) {
        if (-not $CredentialMap.ContainsKey($m.Value) -and
            $m.Value -ne 'REPLACE_WITH_ERROR_WORKFLOW_ID' -and
            $m.Value -ne 'REPLACE_WITH_WORKFLOW_B_ID') {
            $remaining += $m.Value
        }
    }
}

$remaining = $remaining | Sort-Object -Unique
if ($remaining.Count -gt 0) {
    Write-Host 'Still to do in the n8n UI:' -ForegroundColor Yellow
    foreach ($r in $remaining) {
        Write-Host "  - $r" -ForegroundColor Yellow
    }
    Write-Host ''
    Write-Host 'Open each node that shows a credential warning and pick the credential you created.'
    Write-Host 'To skip this next time, pass the ids (not the secrets) via -CredentialMap.'
}

if (-not $Activate) {
    Write-Host ''
    Write-Host 'Workflows were pushed but NOT activated. Re-run with -Activate once credentials are set.'
    Write-Host 'Activating A registers the Telegram webhook and the bot starts responding to real users.'
}

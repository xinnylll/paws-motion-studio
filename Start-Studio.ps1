$ErrorActionPreference = 'Stop'
$studioUrl = 'http://127.0.0.1:4317'

function Test-Studio {
    try {
        $config = Invoke-RestMethod -Uri "$studioUrl/api/config" -TimeoutSec 2
        return $null -ne $config.PSObject.Properties['rigReady']
    } catch {
        return $false
    }
}

if (-not (Test-Studio)) {
    Push-Location -LiteralPath $PSScriptRoot
    try {
        if (-not (Test-Path -LiteralPath 'node_modules/three/package.json')) {
            & npm.cmd ci
            if ($LASTEXITCODE -ne 0) { throw 'Could not install PAWS Motion Studio dependencies.' }
        }
        New-Item -ItemType Directory -Path '.data' -Force | Out-Null
        $node = (Get-Command node.exe).Source
        $process = Start-Process -FilePath $node -ArgumentList '--env-file-if-exists=.env', 'server.mjs' `
            -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput '.data/studio.log' -RedirectStandardError '.data/studio-error.log'
        for ($attempt = 0; $attempt -lt 20 -and -not (Test-Studio) -and -not $process.HasExited; $attempt++) {
            Start-Sleep -Milliseconds 300
        }
        if (-not (Test-Studio)) { throw 'The local studio failed to start. See .data/studio-error.log.' }
    } finally {
        Pop-Location
    }
}

Start-Process $studioUrl

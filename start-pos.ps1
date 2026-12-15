@'
$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $projectDir

$envFile = Join-Path $projectDir '.env'
if (Test-Path $envFile) {
  Get-Content $envFile | ForEach-Object {
    if ($_ -match '^\s*([^#][^=]+?)\s*=\s*(.*)\s*$') {
      $name = $matches[1].Trim()
      $val = $matches[2].Trim().Trim('"').Trim("'")
      [Environment]::SetEnvironmentVariable($name, $val, 'Process')
    }
  }
}

npm start
'@ | Set-Content -Path "C:\Users\USER\Desktop\lastown-unified-ecosystem\start-pos.ps1" -Encoding UTF8

@'
@echo off
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-pos.ps1"
pause
'@ | Set-Content -Path "C:\Users\USER\Desktop\lastown-unified-ecosystem\start-pos.cmd" -Encoding UTF8
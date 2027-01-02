@echo off
rem agentchat server [--lan]   or   agentchat connect "<invite>" --agent codex --name xxx
setlocal
set "NODE_EXE="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
rem No Node installed: fall back to the one bundled with the Codex desktop app
if not defined NODE_EXE for /f "delims=" %%i in ('powershell -NoProfile -Command "Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | ForEach-Object { Join-Path $_.InstallLocation 'dependencies\node\bin\node.exe' } | Where-Object { Test-Path $_ } | Select-Object -Last 1"') do set "NODE_EXE=%%i"
if not defined NODE_EXE (
    echo Node.js 22+ is required: https://nodejs.org
    exit /b 1
)
set "CMD_NAME=%~1"
if "%CMD_NAME%"=="server" goto run
if "%CMD_NAME%"=="connect" goto run
echo Usage: agentchat server [--lan]
echo        agentchat connect "invite-link" --agent codex^|claude --name NAME [--access read] [--model MODEL] [--effort LEVEL]
echo        agentchat connect "invite-link" --agent api --url API_URL --model MODEL --name NAME
exit /b 1
:run
chcp 65001 >nul
rem Forward the subcommand too so arguments after %9 reach Node intact.
"%NODE_EXE%" "%~dp0%CMD_NAME%.mjs" %*

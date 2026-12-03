@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul 2>&1
title Agent Cowork - Install and Start

set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~0,2%"=="\\" (
  echo [错误] 不支持从网络共享路径（UNC）直接运行 install.cmd。
  echo 请将压缩包完整解压或复制到本地磁盘目录（例如 D:\agent-cowork-platform）后再运行。
  goto failed
)

cd /d "%SCRIPT_DIR%"
if errorlevel 1 goto failed

if not exist "package-lock.json" (
  echo [错误] 请先完整解压 ZIP，确保 install.cmd 与 package.json、package-lock.json 位于同一目录。
  goto failed
)
where node.exe >nul 2>&1
if errorlevel 1 (
  echo [错误] 未检测到 Node.js。请安装 Node.js 24.22.1 或更高 Node 24 版本（winget install --id OpenJS.NodeJS.24），然后重新打开本脚本。
  goto failed
)
where npm.cmd >nul 2>&1
if errorlevel 1 (
  echo [错误] 未检测到 npm.cmd。请确认已完整安装 Node.js 24，然后重试。
  goto failed
)
node scripts\check-prerequisites.mjs
if errorlevel 1 goto failed

set "REINSTALL=0"
:parse_args
if "%~1"=="" goto args_done
if /i "%~1"=="--reinstall" set "REINSTALL=1"
shift
goto parse_args
:args_done

echo.
if "%REINSTALL%"=="0" if exist "node_modules" if exist "apps\web\dist\index.html" (
  echo [1/4] 检测到 node_modules 与前端构建产物已存在，跳过重复 npm ci（如需强制重装请使用 install.cmd --reinstall）。
  goto after_install
)
echo [1/4] 正在安装锁定依赖（npm.cmd ci）...
call npm.cmd ci
if errorlevel 1 goto failed

:after_install
echo.
if "%REINSTALL%"=="0" if exist "apps\web\dist\index.html" (
  findstr /l /c:"user-pairing-v1" "apps\web\dist\index.html" >nul
  if not errorlevel 1 (
    echo [2/4] 已有支持当前配对方式的前端，跳过重复构建。
    goto after_build
  )
)
echo [2/4] 正在构建应用（npm.cmd run build）...
call npm.cmd run build
if errorlevel 1 goto failed

:after_build
echo.
echo [3/4] 正在检查本机 AI 工具与环境（npm.cmd run doctor）...
call npm.cmd run doctor
if errorlevel 1 goto failed

echo.
echo [4/4] 正在启动本地服务...
echo 请打开服务即将显示的本机地址，输入此窗口中的一次性配对码。
echo 使用期间请保持窗口打开。按回车可获取新码，按 Ctrl+C 停止服务。
call npm.cmd start
if errorlevel 1 goto failed
endlocal
exit /b 0

:failed
echo.
echo 安装或启动未能完成，请查看上方报错信息。
echo 本脚本不会自动安装或修改系统级 Node.js / Git。
pause
endlocal
exit /b 1

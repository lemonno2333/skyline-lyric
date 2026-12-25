@echo off
setlocal
REM Skyline lyric overlay host build.
REM Works both in GitHub Actions (ilammy/msvc-dev-cmd) and on local machines via vswhere.

where cl >nul 2>nul
if not errorlevel 1 goto :vc_ready

set "VCVARS="
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" goto :try_fallback_vc
for /f "usebackq tokens=*" %%I in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSINST=%%I"
if defined VSINST if exist "%VSINST%\VC\Auxiliary\Build\vcvars64.bat" set "VCVARS=%VSINST%\VC\Auxiliary\Build\vcvars64.bat"

:try_fallback_vc
if not defined VCVARS if exist "D:\VisualStudio\VisualStudio\VC\Auxiliary\Build\vcvars64.bat" set "VCVARS=D:\VisualStudio\VisualStudio\VC\Auxiliary\Build\vcvars64.bat"
if not defined VCVARS (
  echo [ERROR] Could not locate MSVC vcvars64.bat. Install VS2022 Build Tools or run from a Developer Command Prompt.
  exit /b 1
)
call "%VCVARS%" >nul
if errorlevel 1 (
  echo [ERROR] vcvars64.bat failed
  exit /b 1
)

:vc_ready
set "ROOT=%~dp0"
if defined WEBVIEW2_SDK (
  set "SDK=%WEBVIEW2_SDK%"
) else (
  set "SDK=%ROOT%third_party\webview2\build\native"
)
set "WEB=%ROOT%bin\web"
set "RENDERER=%ROOT%..\renderer"

REM Output name is overridable so a dev copy can be built while an already-running
REM overlay.exe still holds a lock on the canonical file (Windows locks the image).
set "EXE=%~1"
if "%EXE%"=="" set "EXE=overlay.exe"

if not exist "%SDK%\include\WebView2.h" (
  echo [ERROR] WebView2 SDK not found at "%SDK%\include\WebView2.h"
  exit /b 1
)
if not exist "%RENDERER%\skyline.js" (
  echo [ERROR] renderer sources not found at "%RENDERER%"
  exit /b 1
)

if not exist "%ROOT%bin"   mkdir "%ROOT%bin"
if not exist "%ROOT%build" mkdir "%ROOT%build"
if not exist "%WEB%"       mkdir "%WEB%"

REM The renderer is developed as a plain browser page; the host serves the very
REM same files over its local HTTP server. No build step for the JS, just a copy.
REM Keep this list in sync with the imports in overlay.html — a missing module
REM shows up as a blank window with no console output.
echo [1/3] copying renderer into bin\web
for %%F in (overlay.html skyline.css skyline.js timing.js deterministic-random.js ambient-field.js central-lyrics.js lyric-format.js accent.js host-bridge.js) do (
  copy /Y "%RENDERER%\%%F" "%WEB%\%%F" >nul
  if errorlevel 1 ( echo [ERROR] failed to copy %%F & exit /b 1 )
)

echo [2/3] compiling resources (manifest + version info)
rc /nologo /I"%ROOT%src" /fo"%ROOT%build\overlay.res" "%ROOT%src\overlay.rc"
if errorlevel 1 ( echo. & echo [FAILED] resource compile error & exit /b 1 )

echo [3/3] compiling %EXE%
cl /nologo /std:c++20 /EHsc /W3 /O2 /MT /utf-8 ^
   /DUNICODE /D_UNICODE /DWIN32_LEAN_AND_MEAN /DNOMINMAX ^
   /I"%SDK%\include" ^
   /Fo"%ROOT%build\\" ^
   /Fe"%ROOT%bin\%EXE%" ^
   "%ROOT%src\main.cpp" ^
   "%ROOT%src\util.cpp" ^
   "%ROOT%src\http_server.cpp" ^
   "%ROOT%src\web_host.cpp" ^
   "%ROOT%build\overlay.res" ^
   /link /SUBSYSTEM:WINDOWS /LIBPATH:"%SDK%\x64" WebView2LoaderStatic.lib ^
   ole32.lib oleaut32.lib user32.lib gdi32.lib advapi32.lib shlwapi.lib ^
   version.lib bcrypt.lib ws2_32.lib shell32.lib

if errorlevel 1 ( echo. & echo [FAILED] compile/link error & exit /b 1 )

echo.
echo [OK] output: %ROOT%bin\%EXE%
echo      web assets: %WEB%

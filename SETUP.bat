@echo off
rem ============================================================
rem  PolyStrata MCP plugin — universal setup (Windows)
rem  Installs and verifies everything the plugin needs, keeping
rem  ALL heavy data inside this project folder.
rem  Idempotent: safe to run again at any time.
rem ============================================================
setlocal DisableDelayedExpansion
set "PYTHONUTF8=1"
title PolyStrata MCP — SETUP
cd /d "%~dp0"

set "STATUS_OK=[OK]"
set "STATUS_SKIP=[SKIP]"
set "STATUS_DO=[DO ]"
set "STATUS_FAIL=[FAIL]"

echo.
echo ============================================================
echo   PolyStrata MCP plugin - SETUP
echo   Project folder: %CD%
echo ============================================================
echo.

rem ---------- 1. Node.js (the MCP server runtime) ----------
where node >nul 2>nul
if errorlevel 1 goto :no_node
for /f "delims=" %%v in ('node --version 2^>nul') do set "NODE_VER=%%v"
echo %STATUS_OK% Node.js %NODE_VER%
goto :check_git
:no_node
echo %STATUS_FAIL% Node.js not found. Install Node.js LTS (https://nodejs.org) and run SETUP.bat again.
echo              The MCP server needs node.exe to run.
goto :fail

rem ---------- 2. Git (clones PolyStrata) ----------
:check_git
where git >nul 2>nul
if errorlevel 1 goto :no_git
echo %STATUS_OK% Git found
goto :check_poly
:no_git
echo %STATUS_FAIL% Git not found. Install Git (https://git-scm.com) and run SETUP.bat again.
goto :fail

rem ---------- 3. PolyStrata repo (the inference engine) ----------
:check_poly
if exist "polystrata\terminal\serve\server.py" goto :poly_ok
echo %STATUS_DO% Cloning PolyStrata (the open-source inference engine)...
git clone --depth 1 https://github.com/simplexai-labs/PolyStrata.git polystrata
if errorlevel 1 goto :poly_fail
goto :poly_done
:poly_ok
echo %STATUS_SKIP% PolyStrata already cloned (run SETUP.bat with "update" to refresh)
:poly_done
if not exist "polystrata\START-HERE.bat" goto :poly_fail
echo %STATUS_OK% PolyStrata ready: polystrata\
goto :check_model

rem ---------- 4. qwen36 model (the agent brain) ----------
:check_model
if exist "PolyStrata-data\models\qwen36-UD-Q3_K_M\Qwen3.6-35B-A3B-UD-Q3_K_M.gguf" goto :model_ok
if exist "PolyStrata-data\models\qwen36-UD-Q4_K_M\Qwen3.6-35B-A3B-UD-Q4_K_M.gguf" goto :model_ok
echo %STATUS_DO% The qwen36 model is missing. PolyStrata's installer downloads it
echo              (~13-17 GB from HuggingFace) into PolyStrata-data\ on first run.
echo              Put your own Qwen3.6-35B-A3B MTP-GGUF into models\gguf\ to skip the download.
if not exist "models\gguf" mkdir "models\gguf"
echo %STATUS_SKIP% models\gguf\ created - drop a Qwen3.6-35B-A3B MTP-GGUF there and re-run SETUP.bat,
echo              or re-run SETUP.bat again to download UD-Q3_K_M automatically.
set "MODEL_PRESENT=0"
goto :venv
:model_ok
echo %STATUS_OK% qwen36 model present
set "MODEL_PRESENT=1"

rem ---------- 5. Python venv + PolyStrata engine ----------
:venv
if exist "polystrata\terminal\.venv\Scripts\python.exe" goto :venv_ok
echo %STATUS_DO% Creating the Python environment (PolyStrata's installer handles everything;
echo              installs Python 3.12 for your user account if missing)...
if not exist "PolyStrata-data" mkdir "PolyStrata-data"
call polystrata\START-HERE.bat --family qwen36 --model UD-Q3_K_M --data-dir "%CD%\PolyStrata-data" --gguf-dir "%CD%\models\gguf" --yes --no-start
if exist "polystrata\terminal\.venv\Scripts\python.exe" goto :venv_ok
echo %STATUS_FAIL% The PolyStrata environment failed to build. Read the messages above.
goto :fail
:venv_ok
echo %STATUS_OK% PolyStrata environment ready

rem ---------- 6. models.json (custom providers; keys stay local) ----------
if exist "plugins\strata-mcp\models.json" goto :models_ok
if exist "plugins\strata-mcp\models.sealed" goto :models_ok
if exist "plugins\strata-mcp\models.example.json" copy "plugins\strata-mcp\models.example.json" "plugins\strata-mcp\models.json" >nul
:models_ok
echo %STATUS_OK% models.json ready (custom OpenAI-compatible providers; keys optional)

rem ---------- 7. Verification ----------
echo.
echo === VERIFICATION ===
set "VERIFY_FAIL=0"
if exist "plugins\strata-mcp\scripts\mcp-server.mjs" (echo %STATUS_OK% MCP server script) else (echo %STATUS_FAIL% MCP server script MISSING & set "VERIFY_FAIL=1")
if exist "plugins\strata-mcp\.zcode-plugin\plugin.json" (echo %STATUS_OK% Plugin manifest) else (echo %STATUS_FAIL% Plugin manifest MISSING & set "VERIFY_FAIL=1")
if exist "plugins\strata-mcp\skills\strata-mcp\SKILL.md" (echo %STATUS_OK% Skill docs) else (echo %STATUS_FAIL% Skill docs MISSING & set "VERIFY_FAIL=1")
if exist "polystrata\terminal\serve\server.py" (echo %STATUS_OK% PolyStrata serve script) else (echo %STATUS_FAIL% PolyStrata serve script MISSING & set "VERIFY_FAIL=1")
if exist "PolyStrata-data\models\qwen36-UD-Q3_K_M\Qwen3.6-35B-A3B-UD-Q3_K_M.gguf" (echo %STATUS_OK% Model: qwen36 UD-Q3_K_M) else (if "%MODEL_PRESENT%"=="1" (echo %STATUS_OK% Model file) else (echo %STATUS_SKIP% Model: will download on first engine start))
node --check "plugins\strata-mcp\scripts\mcp-server.mjs" 2>nul
if errorlevel 1 (echo %STATUS_FAIL% MCP server syntax check FAILED & set "VERIFY_FAIL=1") else (echo %STATUS_OK% MCP server syntax check)

echo.
echo ============================================================
if "%VERIFY_FAIL%"=="1" goto :verify_fail
echo   ALL CHECKS PASSED.
echo.
echo   NEXT STEPS:
echo   1. ZCode: Settings ^> Plugins ^> Add marketplace from folder
echo      ^> select: %CD%\plugins\marketplace.json
echo      Install the "strata-mcp" plugin, then restart ZCode.
echo   2. In ZCode, call the agent:
echo         agent { "model": "qwen36", "task": "your task here" }
echo      The engine auto-starts on first call (the model loads in ~1 min).
echo   3. Optional providers (DeepSeek, OpenRouter...): edit
echo      plugins\strata-mcp\models.json, then call seal_models in ZCode
echo      to DPAPI-encrypt the keys.
goto :end
:verify_fail
echo   SOME CHECKS FAILED - fix the [FAIL] lines above and re-run SETUP.bat.
goto :end

:no_node
:no_git
:poly_fail
:fail
echo.
echo   SETUP FAILED - fix the problems above and re-run SETUP.bat.
goto :end
:end
echo.
pause

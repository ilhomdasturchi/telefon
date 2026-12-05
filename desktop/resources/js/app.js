/* global Neutralino, NL_PATH, NL_OS, NL_DEFAULT_UPDATE_URL, NL_CALL_API_PORT */

const FALLBACK_UPDATE_URL = "https://marvar.id/media/telefon/telefon.exe";
const DEFAULT_UPDATE_URL =
  (typeof NL_DEFAULT_UPDATE_URL === "string" && NL_DEFAULT_UPDATE_URL.trim()) ||
  FALLBACK_UPDATE_URL;

const STORAGE_UPDATE = "updateUrl";
const STORAGE_AUTOSTART = "autostartPref"; // "on" | "off" — missing means default on
const STORAGE_AUTOUPDATE = "autoUpdatePref"; // "on" | "off" — missing means default on
const STATE_FILE = "update-state.json";
const BACKEND_EXE = "AiPhone.exe";
const LOG_REL = "logs/aiphone.log";
const SHELL_LOG_REL = "logs/shell.log";
const ENV_REL = ".env";
const UPDATE_POLL_MS = 15 * 60 * 1000;

const $ = (id) => document.getElementById(id);

let callApiPort =
  (typeof NL_CALL_API_PORT === "string" && NL_CALL_API_PORT.trim()) || "5090";
const shellNotes = [];
let backendToggleBusy = false;

function appDir() {
  return (typeof NL_PATH === "string" && NL_PATH) || ".";
}

function joinPath(...parts) {
  const sep = NL_OS === "Windows" ? "\\" : "/";
  return parts
    .filter((p) => p !== undefined && p !== null && String(p).length)
    .map((p, i) =>
      i === 0 ? String(p).replace(/[/\\]+$/, "") : String(p).replace(/^[/\\]+/, ""),
    )
    .join(sep);
}

function quoteCmd(path) {
  return `"${String(path).replace(/"/g, "")}"`;
}

function note(msg) {
  const line = `[shell] ${new Date().toISOString()} ${msg}`;
  shellNotes.push(line);
  if (shellNotes.length > 80) shellNotes.shift();
  const el = $("updateMsg");
  if (el) el.textContent = msg;
  const st = $("stUpdate");
  if (st) st.textContent = msg;
  return appendShellLog(line).catch(() => {});
}

async function appendShellLog(line) {
  const prev = await readText(SHELL_LOG_REL, "");
  await writeText(SHELL_LOG_REL, `${prev}${line}\n`);
}

async function exec(cmd, opts = {}) {
  return Neutralino.os.execCommand(cmd, {
    background: !!opts.background,
    cwd: opts.cwd || appDir(),
  });
}

async function readText(rel, fallback = "") {
  try {
    return await Neutralino.filesystem.readFile(toAbs(rel));
  } catch {
    return fallback;
  }
}

async function writeText(rel, text) {
  const full = toAbs(rel);
  const parent = full.replace(/[/\\][^/\\]+$/, "");
  try {
    await Neutralino.filesystem.createDirectory(parent);
  } catch {
    /* exists */
  }
  await Neutralino.filesystem.writeFile(full, text);
}

function toAbs(relOrAbs) {
  if (!relOrAbs) return appDir();
  if (/^[a-zA-Z]:[\\/]/.test(relOrAbs) || relOrAbs.startsWith("\\\\")) return relOrAbs;
  return joinPath(appDir(), relOrAbs);
}

async function pathExists(relOrAbs) {
  try {
    await Neutralino.filesystem.getStats(toAbs(relOrAbs));
    return true;
  } catch {
    return false;
  }
}

function parseEnv(text) {
  const out = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
  }
  return out;
}

function upsertEnv(text, patch) {
  const lines = String(text || "").split(/\r?\n/);
  const seen = new Set();
  const keys = Object.keys(patch);
  const next = lines.map((line) => {
    const t = line.trim();
    if (!t || t.startsWith("#") || !t.includes("=")) return line;
    const eq = t.indexOf("=");
    const key = t.slice(0, eq).trim();
    if (!(key in patch)) return line;
    seen.add(key);
    return `${key}=${patch[key]}`;
  });
  for (const key of keys) {
    if (!seen.has(key)) next.push(`${key}=${patch[key]}`);
  }
  let body = next.join("\n");
  if (!body.endsWith("\n")) body += "\n";
  return body;
}

async function isBackendRunning() {
  if (NL_OS !== "Windows") return false;
  try {
    const res = await exec(
      `powershell -NoProfile -Command "if (Get-Process -Name 'AiPhone' -ErrorAction SilentlyContinue) {'1'} else {'0'}"`,
    );
    const out = String(res.stdOut || "")
      .replace(/\uFEFF/g, "")
      .trim();
    return out === "1" || out.endsWith("\n1") || /\b1\b/.test(out.split(/\r?\n/).pop() || "");
  } catch (err) {
    await note(`process check failed: ${err.message || err}`);
    return false;
  }
}

let backendStartLock = null;

async function startBackend() {
  // One in-flight start only — stops Telefon from launching two AiPhone.exe.
  if (backendStartLock) return backendStartLock;
  backendStartLock = (async () => {
    const exe = toAbs(BACKEND_EXE);
    if (!(await pathExists(exe))) {
      throw new Error(`Missing ${BACKEND_EXE} in ${appDir()}`);
    }
    if (await isBackendRunning()) {
      await note("Backend already running");
      return;
    }

    await note(`Starting ${exe}`);
    // Detached start only — Neutralino spawnProcess has crashed the shell on Windows
    await exec(
      `cmd /c start "AiPhone" /D ${quoteCmd(appDir())} ${quoteCmd(exe)} --no-autostart`,
      { background: true },
    );

    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 400));
      if (await isBackendRunning()) {
        await note("Backend process is up");
        return;
      }
    }
    const logTail = (await readText(LOG_REL, "")).trim().split(/\r?\n/).slice(-8).join(" | ");
    throw new Error(
      logTail
        ? `Backend did not stay running. Log: ${logTail}`
        : `Backend did not stay running (no ${LOG_REL} yet). Check GEMINI_API_KEY in .env`,
    );
  })().finally(() => {
    backendStartLock = null;
  });
  return backendStartLock;
}

async function stopBackend() {
  if (NL_OS !== "Windows") return;
  await note("Stopping AiPhone.exe");
  await exec(`taskkill /IM AiPhone.exe /F`);
}

function phoneLabel(st) {
  const ext = st.extension || "101";
  if (st.busy) return `in call (${ext})`;
  if (st.registered) return `registered (${ext})`;
  return `waiting (${ext})`;
}

/** Webview fetch to the call API is cross-origin and fails without CORS. */
async function readLocalJson(url) {
  try {
    const res = await fetch(url, { cache: "no-store" });
    if (res.ok) return await res.json();
  } catch {
    /* fall through to curl */
  }
  try {
    const res = await exec(`curl.exe -sS -m 2 ${quoteCmd(url)}`);
    const out = String(res.stdOut || "")
      .replace(/^\uFEFF/, "")
      .trim();
    if (!out.startsWith("{")) return null;
    return JSON.parse(out);
  } catch {
    return null;
  }
}

async function fetchStatus() {
  const ports = Array.from(
    new Set([String(callApiPort), "5090", "8088"].filter(Boolean)),
  );
  for (const port of ports) {
    for (const path of ["/api/status", "/api/health"]) {
      const body = await readLocalJson(`http://127.0.0.1:${port}${path}`);
      if (!body || typeof body !== "object") continue;
      callApiPort = String(body.callApiPort || port);
      return body;
    }
  }
  return null;
}

function setBadge(running) {
  const el = $("backendBadge");
  el.textContent = running ? "Backend on" : "Backend off";
  el.className = `badge ${running ? "badge-on" : "badge-off"}`;
  const sw = $("chkBackend");
  if (sw && !backendToggleBusy) {
    sw.checked = !!running;
  }
}

async function refreshStatus() {
  let running = false;
  try {
    running = await isBackendRunning();
  } catch {
    running = false;
  }
  setBadge(running);
  const st = running ? await fetchStatus() : null;
  $("stBind").textContent = (st && st.bindIp) || $("inpBind").value || "—";
  $("stAdvertise").textContent = (st && st.advertiseIp) || $("inpAdvertise").value || "—";
  $("stSipPort").textContent =
    (st && st.sipPort != null ? String(st.sipPort) : "") || $("inpSipPort").value || "—";
  $("stAppDir").textContent = appDir();

  if (!running) {
    $("stPhone").textContent = "backend stopped";
    $("stCallApi").textContent = `waiting :${callApiPort}`;
  } else if (!st) {
    $("stPhone").textContent = "starting…";
    $("stCallApi").textContent = `http://127.0.0.1:${callApiPort}`;
  } else {
    $("stPhone").textContent = phoneLabel(st);
    $("stCallApi").textContent = st.callApiEnabled
      ? `enabled :${st.callApiPort || callApiPort}`
      : `status only :${st.callApiPort || callApiPort}`;
  }
}

async function loadEnvIntoForm() {
  const env = parseEnv(await readText(ENV_REL, ""));
  $("inpBind").value = env.BIND_IP || "0.0.0.0";
  $("inpAdvertise").value = env.SIP_ADVERTISE_IP || "";
  $("inpSipPort").value = env.SIP_PORT || "5060";
  if (env.CALL_API_PORT) callApiPort = env.CALL_API_PORT;
  if (!(await pathExists(ENV_REL))) {
    await note(`No .env beside telefon.exe (${toAbs(ENV_REL)})`);
  }
  return env;
}

async function saveIpAndRestart() {
  const patch = {
    BIND_IP: $("inpBind").value.trim() || "0.0.0.0",
    SIP_ADVERTISE_IP: $("inpAdvertise").value.trim(),
    SIP_PORT: $("inpSipPort").value.trim() || "5060",
  };
  const cur = await readText(ENV_REL, "");
  await writeText(ENV_REL, upsertEnv(cur, patch));
  if (await isBackendRunning()) {
    await stopBackend();
    await new Promise((r) => setTimeout(r, 800));
  }
  await startBackend();
  await refreshStatus();
  await refreshLogs();
}

async function refreshLogs() {
  const backend = await readText(LOG_REL, "");
  const shell = await readText(SHELL_LOG_REL, "");
  const parts = [];
  if (shellNotes.length) parts.push(shellNotes.join("\n"));
  if (shell.trim()) parts.push(shell.trim());
  if (backend.trim()) parts.push(backend.trim());
  const view = $("logView");
  view.textContent = parts.join("\n\n---\n\n") || "(no log file yet — turn Backend on)";
  view.scrollTop = view.scrollHeight;
}

async function clearBackendLogViaApi() {
  const ports = Array.from(
    new Set([String(callApiPort), "5090", "8088"].filter(Boolean)),
  );
  for (const port of ports) {
    const url = `http://127.0.0.1:${port}/api/logs/clear`;
    try {
      const res = await exec(`curl.exe -sS -m 2 -f -X POST ${quoteCmd(url)}`);
      const out = String(res.stdOut || "").trim();
      if ((!res.exitCode || res.exitCode === 0) && out.includes('"ok"')) return true;
    } catch {
      /* try next */
    }
  }
  return false;
}

function psLiteral(path) {
  return `'${String(path).replace(/'/g, "''")}'`;
}

async function truncateLogFile(rel) {
  const abs = toAbs(rel);
  const p = psLiteral(abs);
  // Single-quoted path: double quotes here make cmd.exe launch the .log in Notepad.
  await exec(
    `powershell -NoProfile -Command "$p=${p}; $dir=Split-Path -Parent $p; if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }; if (Test-Path -LiteralPath $p) { Clear-Content -LiteralPath $p -Force -ErrorAction Stop } else { New-Item -ItemType File -Force -Path $p | Out-Null }"`,
  );
}

async function clearLogs() {
  shellNotes.length = 0;
  const view = $("logView");
  if (view) view.textContent = "(clearing…)";

  let backendCleared = false;
  try {
    if (await isBackendRunning()) {
      backendCleared = await clearBackendLogViaApi();
    }
  } catch {
    backendCleared = false;
  }

  try {
    await truncateLogFile(SHELL_LOG_REL);
  } catch (err) {
    await note(`Could not clear shell.log: ${err.message || err}`);
  }

  if (!backendCleared) {
    try {
      await truncateLogFile(LOG_REL);
    } catch (err) {
      await note(
        `Could not clear aiphone.log while backend holds it: ${err.message || err}`,
      );
    }
  }

  shellNotes.length = 0;
  await note("Logs cleared");
  await refreshLogs();
}

async function getAutostartEnabled() {
  if (NL_OS !== "Windows") return false;
  try {
    const res = await exec(
      `reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" /v Telefon`,
    );
    return /Telefon/i.test(String(res.stdOut || ""));
  } catch {
    return false;
  }
}

async function readAutostartPref() {
  try {
    const v = String((await Neutralino.storage.getData(STORAGE_AUTOSTART)) || "")
      .trim()
      .toLowerCase();
    if (v === "on" || v === "off") return v;
  } catch {
    /* first run */
  }
  return null; // default: on
}

async function writeAutostartPref(enabled) {
  try {
    await Neutralino.storage.setData(STORAGE_AUTOSTART, enabled ? "on" : "off");
  } catch {
    /* ignore */
  }
}

async function setAutostart(enabled) {
  if (NL_OS !== "Windows") return false;
  const exe = joinPath(appDir(), "telefon.exe");
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  if (enabled) {
    const res = await exec(
      `reg add "${key}" /v Telefon /t REG_SZ /d ${quoteCmd(exe)} /f`,
    );
    if (res.exitCode && res.exitCode !== 0) {
      await note(`Autostart failed: ${String(res.stdErr || res.stdOut || res.exitCode).trim()}`);
      return false;
    }
    await writeAutostartPref(true);
    await note("Starts with Windows");
    return true;
  }
  const res = await exec(`reg delete "${key}" /v Telefon /f`);
  if (res.exitCode && res.exitCode !== 0 && !/unable to find/i.test(String(res.stdErr || ""))) {
    await note(`Could not turn off autostart: ${String(res.stdErr || res.stdOut || "").trim()}`);
    return false;
  }
  await writeAutostartPref(false);
  await note("Does not start with Windows");
  return true;
}

/** Default ON. Respects a saved off preference. Syncs the Run registry key. */
async function ensureAutostartDefault() {
  const pref = await readAutostartPref();
  const wantOn = pref !== "off";
  const on = await getAutostartEnabled();
  if (wantOn && !on) {
    const ok = await setAutostart(true);
    $("chkAutostart").checked = ok ? true : await getAutostartEnabled();
    return;
  }
  if (!wantOn && on) {
    await setAutostart(false);
  }
  $("chkAutostart").checked = wantOn && (await getAutostartEnabled());
}

let quitting = false;

async function quitApp() {
  if (quitting) return;
  quitting = true;
  try {
    await stopBackend();
  } catch {
    /* still exit the shell */
  }
  try {
    await Neutralino.app.exit();
  } catch {
    /* ignore */
  }
}

/**
 * Only one telefon.exe UI. A second launch focuses the first window and
 * kills the extras (including this process if it is not the oldest).
 * Returns false when this process should stop.
 */
async function enforceSingleShellInstance() {
  if (NL_OS !== "Windows") return true;
  const rel = ".tmp/single-instance.ps1";
  const script = [
    "Add-Type -TypeDefinition @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public class TelefonWin {",
    "  [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);",
    "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);",
    "  [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr hWnd);",
    "}",
    "'@",
    "$all = @(Get-Process -Name 'telefon' -ErrorAction SilentlyContinue | Sort-Object StartTime, Id)",
    "if ($all.Count -le 1) { Write-Output 'solo'; exit 0 }",
    "$keep = $all[0]",
    "$h = $keep.MainWindowHandle",
    "if ($h -ne [IntPtr]::Zero) {",
    "  if ([TelefonWin]::IsIconic($h)) { [void][TelefonWin]::ShowWindow($h, 9) }",
    "  [void][TelefonWin]::ShowWindow($h, 5)",
    "  [void][TelefonWin]::SetForegroundWindow($h)",
    "}",
    "try { (New-Object -ComObject WScript.Shell).AppActivate($keep.Id) | Out-Null } catch {}",
    "$all | Select-Object -Skip 1 | ForEach-Object {",
    "  Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue",
    "}",
    "Write-Output 'culled'",
  ].join("\r\n");
  await writeText(rel, script);
  let out = "";
  try {
    const res = await exec(
      `powershell -NoProfile -ExecutionPolicy Bypass -File ${quoteCmd(toAbs(rel))}`,
    );
    out = String(res.stdOut || "")
      .replace(/\uFEFF/g, "")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .pop();
  } catch {
    // Stop-Process may kill this process mid-exec — treat as duplicate.
    out = "culled";
  }
  if (out === "culled") {
    try {
      await Neutralino.app.exit();
    } catch {
      /* ignore */
    }
    return false;
  }
  return true;
}

function manifestUrlFromUpdateUrl(updateUrl) {
  try {
    const u = new URL(updateUrl);
    const parts = u.pathname.split("/");
    parts[parts.length - 1] = "update.json";
    u.pathname = parts.join("/");
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return "https://marvar.id/media/telefon/update.json";
  }
}

async function fileSha256(absPath) {
  const res = await exec(
    `powershell -NoProfile -Command "(Get-FileHash -Algorithm SHA256 -Path ${quoteCmd(absPath)}).Hash.ToLower()"`,
  );
  const hash = String(res.stdOut || "")
    .replace(/\uFEFF/g, "")
    .trim()
    .toLowerCase()
    .split(/\r?\n/)
    .filter(Boolean)
    .pop();
  if (!hash || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error("Could not hash downloaded package");
  }
  return hash;
}

async function readUpdateState() {
  try {
    return JSON.parse(await readText(STATE_FILE, "{}")) || {};
  } catch {
    return {};
  }
}

async function writeUpdateState(state) {
  await writeText(STATE_FILE, JSON.stringify(state, null, 2));
}

async function downloadToFile(url, destAbs) {
  const dl = await exec(
    `powershell -NoProfile -Command "Invoke-WebRequest -Uri ${quoteCmd(url)} -OutFile ${quoteCmd(destAbs)}; if (-not (Test-Path ${quoteCmd(destAbs)})) { exit 1 }"`,
  );
  if (dl.exitCode && dl.exitCode !== 0) {
    throw new Error(`Download failed (exit ${dl.exitCode})`);
  }
  if (!(await pathExists(destAbs))) {
    throw new Error("Download failed: file missing");
  }
}

/** Load HTTPS text via PowerShell — webview fetch is blocked without CORS. */
async function fetchTextUrl(url) {
  const res = await exec(
    `powershell -NoProfile -Command "(Invoke-WebRequest -Uri ${quoteCmd(url)} -UseBasicParsing).Content"`,
  );
  const out = String(res.stdOut || "")
    .replace(/^\uFEFF/, "")
    .trim();
  if ((res.exitCode && res.exitCode !== 0) || !out) {
    const err = String(res.stdErr || "").trim();
    throw new Error(err || `Fetch failed (exit ${res.exitCode || 1})`);
  }
  return out;
}

async function readAutoUpdatePref() {
  try {
    const v = String((await Neutralino.storage.getData(STORAGE_AUTOUPDATE)) || "")
      .trim()
      .toLowerCase();
    if (v === "on" || v === "off") return v;
  } catch {
    /* first run */
  }
  return null; // default: on
}

async function isAutoUpdateEnabled() {
  return (await readAutoUpdatePref()) !== "off";
}

async function setAutoUpdateEnabled(enabled) {
  try {
    await Neutralino.storage.setData(STORAGE_AUTOUPDATE, enabled ? "on" : "off");
  } catch {
    /* ignore */
  }
  const el = $("chkAutoUpdate");
  if (el) el.checked = !!enabled;
  await note(enabled ? "Auto-update on" : "Auto-update off");
  return true;
}

async function ensureAutoUpdateDefault() {
  const on = await isAutoUpdateEnabled();
  const el = $("chkAutoUpdate");
  if (el) el.checked = on;
  if ((await readAutoUpdatePref()) == null) {
    await Neutralino.storage.setData(STORAGE_AUTOUPDATE, "on");
  }
}

async function maybeAutoCheckUpdates() {
  if (!(await isAutoUpdateEnabled())) return false;
  return checkForUpdates({ apply: true });
}

async function checkForUpdates({ apply = true } = {}) {
  let updateUrl = ($("inpUpdateUrl").value || "").trim() || DEFAULT_UPDATE_URL;
  $("inpUpdateUrl").value = updateUrl;
  try {
    await Neutralino.storage.setData(STORAGE_UPDATE, updateUrl);
  } catch {
    /* ignore */
  }
  const manifestUrl = manifestUrlFromUpdateUrl(updateUrl);
  await note(`Checking ${manifestUrl}`);

  let manifest;
  try {
    manifest = JSON.parse(await fetchTextUrl(manifestUrl));
  } catch (err) {
    await note(`Update check failed: ${err.message || err}`);
    return false;
  }

  const remoteHash = String(manifest.sha256 || "").trim().toLowerCase();
  const packageUrl = String(manifest.url || "").trim();
  if (!remoteHash || !packageUrl) {
    await note("Invalid update.json (need sha256 + url)");
    return false;
  }

  const state = await readUpdateState();
  const localHash = String(state.sha256 || "").trim().toLowerCase();
  if (localHash && localHash === remoteHash) {
    await note(`Up to date (${manifest.version || remoteHash.slice(0, 12)})`);
    return false;
  }

  await note(`Update available: ${manifest.version || "new"}`);
  if (!apply) return true;

  const staging = joinPath(appDir(), "_update_staging");
  const zipPath = joinPath(appDir(), "_update_package.zip");

  try {
    await exec(
      `powershell -NoProfile -Command "Remove-Item -Recurse -Force ${quoteCmd(staging)} -ErrorAction SilentlyContinue"`,
    );
    await downloadToFile(packageUrl, zipPath);
    const got = await fileSha256(zipPath);
    if (got !== remoteHash) {
      throw new Error(`Hash mismatch (got ${got.slice(0, 12)}…)`);
    }
    await exec(
      `powershell -NoProfile -Command "New-Item -ItemType Directory -Force -Path ${quoteCmd(staging)} | Out-Null; Expand-Archive -Path ${quoteCmd(zipPath)} -DestinationPath ${quoteCmd(staging)} -Force"`,
    );

    const list = await exec(
      `powershell -NoProfile -Command "$i=Get-ChildItem -Force ${quoteCmd(staging)}; if ($i.Count -eq 1 -and $i[0].PSIsContainer) { $i[0].FullName } else { '' }"`,
    );
    const inner = String(list.stdOut || "").trim();
    const source = inner || staging;

    const newState = {
      sha256: remoteHash,
      version: manifest.version || "",
      url: packageUrl,
      checkedAt: new Date().toISOString(),
    };
    await Neutralino.filesystem.writeFile(
      joinPath(source, STATE_FILE),
      JSON.stringify(newState, null, 2),
    );
    await writeUpdateState(newState);

    const applyCmd = joinPath(appDir(), "update-apply.cmd");
    const script = [
      "@echo off",
      "setlocal",
      `set "APPDIR=${appDir()}"`,
      `set "SRC=${source}"`,
      'cd /d "%APPDIR%"',
      "timeout /t 3 /nobreak >nul",
      // Wait for clean shell exit; avoid /F kill (triggers Windows crash dialog)
      'powershell -NoProfile -Command "for($i=0;$i -lt 30;$i++){ if(-not (Get-Process -Name telefon -EA SilentlyContinue)){exit 0}; Start-Sleep -m 500 }; exit 0"',
      "taskkill /IM AiPhone.exe /F >nul 2>&1",
      "timeout /t 1 /nobreak >nul",
      'xcopy /E /Y /I "%SRC%\\*" "%APPDIR%\\" >nul',
      'del /f /q "%APPDIR%\\_update_package.zip" >nul 2>&1',
      'rmdir /s /q "%APPDIR%\\_update_staging" >nul 2>&1',
      'start "" "%APPDIR%\\telefon.exe"',
      'del "%~f0"',
    ].join("\r\n");
    await Neutralino.filesystem.writeFile(applyCmd, script);
    await note("Installing update and restarting…");
    await exec(`cmd /c start "" ${quoteCmd(applyCmd)}`, { background: true });
    await Neutralino.app.exit();
    return true;
  } catch (err) {
    await note(`Update failed: ${err.message || err}`);
    return false;
  }
}

async function initWindowCloseBehavior() {
  // Windows Neutralino 5.5 loads the tray PNG through resources::getFile,
  // so the path must be a bundled resource (not a loose file next to the exe).
  let trayOk = false;
  const iconCandidates = [
    "/resources/icons/trayIcon.png",
    "/icons/trayIcon.png",
    "/resources/icons/appIcon.png",
  ];
  for (const icon of iconCandidates) {
    try {
      await Neutralino.os.setTray({
        icon,
        menuItems: [
          { id: "open", text: "Open" },
          { text: "-" },
          { id: "exit", text: "Exit" },
        ],
      });
      trayOk = true;
      await note(`Tray ready (${icon})`);
      break;
    } catch (err) {
      await note(`Tray skip ${icon}: ${err.message || err}`);
    }
  }
  if (!trayOk) await note("Tray icon failed — X will minimize instead of hide");

  await Neutralino.events.on("trayMenuItemClicked", async (ev) => {
    const detail = (ev && ev.detail) || {};
    const id = String(detail.id || "");
    if (id === "open") {
      try {
        await Neutralino.window.show();
        await Neutralino.window.focus();
      } catch {
        /* ignore */
      }
    }
    if (id === "exit") await quitApp();
  });

  await Neutralino.events.on("windowClose", async () => {
    try {
      if (trayOk) await Neutralino.window.hide();
      else await Neutralino.window.minimize();
    } catch {
      /* ignore */
    }
  });
}

async function init() {
  if (!(await enforceSingleShellInstance())) return;

  await note(`App dir: ${appDir()}`);

  let updateUrl = DEFAULT_UPDATE_URL;
  try {
    const saved = await Neutralino.storage.getData(STORAGE_UPDATE);
    if (saved && String(saved).trim()) updateUrl = String(saved).trim();
  } catch {
    /* first run */
  }
  $("inpUpdateUrl").value = updateUrl;

  await loadEnvIntoForm();
  try {
    await ensureAutostartDefault();
  } catch (err) {
    $("chkAutostart").checked = false;
    await note(`Autostart setup failed: ${err.message || err}`);
  }
  try {
    await ensureAutoUpdateDefault();
  } catch {
    if ($("chkAutoUpdate")) $("chkAutoUpdate").checked = true;
  }

  $("chkBackend").addEventListener("change", async (ev) => {
    const wantOn = !!ev.target.checked;
    backendToggleBusy = true;
    ev.target.disabled = true;
    try {
      if (wantOn) {
        try {
          await startBackend();
        } catch (err) {
          await note(String(err.message || err));
        }
      } else {
        await stopBackend();
      }
    } finally {
      backendToggleBusy = false;
      ev.target.disabled = false;
      await refreshStatus();
      await refreshLogs();
    }
  });
  $("btnSaveIp").addEventListener("click", () =>
    saveIpAndRestart().catch((e) => note(String(e.message || e))),
  );
  $("btnReloadIp").addEventListener("click", () => loadEnvIntoForm().then(refreshStatus));
  $("btnRefreshLogs").addEventListener("click", () => refreshLogs());
  $("btnClearLogs").addEventListener("click", () =>
    clearLogs().catch((e) => note(String(e.message || e))),
  );
  $("chkAutostart").addEventListener("change", async (ev) => {
    const want = !!ev.target.checked;
    const ok = await setAutostart(want);
    if (!ok) ev.target.checked = await getAutostartEnabled();
  });
  $("chkAutoUpdate").addEventListener("change", async (ev) => {
    await setAutoUpdateEnabled(!!ev.target.checked);
  });
  $("btnSaveUpdateUrl").addEventListener("click", async () => {
    const v = $("inpUpdateUrl").value.trim() || DEFAULT_UPDATE_URL;
    $("inpUpdateUrl").value = v;
    await Neutralino.storage.setData(STORAGE_UPDATE, v);
    await note("Update URL saved");
  });
  $("btnCheckUpdate").addEventListener("click", () => checkForUpdates({ apply: true }));

  await initWindowCloseBehavior();
  await refreshStatus();
  await refreshLogs();

  if (await pathExists(BACKEND_EXE)) {
    if (!(await isBackendRunning())) {
      try {
        await startBackend();
      } catch (err) {
        await note(String(err.message || err));
      }
      await refreshStatus();
      await refreshLogs();
    }
  } else {
    await note(`Place ${BACKEND_EXE} next to telefon.exe (${appDir()})`);
  }

  setInterval(() => {
    refreshStatus().catch(() => {});
  }, 3000);
  setInterval(() => {
    refreshLogs().catch(() => {});
  }, 4000);
  setTimeout(() => {
    maybeAutoCheckUpdates().catch((e) => note(String(e.message || e)));
  }, 5000);
  setInterval(() => {
    maybeAutoCheckUpdates().catch(() => {});
  }, UPDATE_POLL_MS);
}

Neutralino.init();
Neutralino.events.on("ready", () => {
  init().catch((err) => {
    const msg = String((err && err.message) || err);
    const el = $("updateMsg");
    if (el) el.textContent = `Init failed: ${msg}`;
    const st = $("stUpdate");
    if (st) st.textContent = `Init failed: ${msg}`;
  });
});

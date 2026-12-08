/* global Neutralino, NL_PATH, NL_OS, NL_APPVERSION, NL_DEFAULT_UPDATE_URL, NL_CALL_API_PORT, NL_APP_VERSION */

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
const LOG_UI_MAX_LINES = 1000;
const LOG_READ_WHOLE_MAX_BYTES = 512 * 1024;
const ENV_REL = ".env";
const UPDATE_POLL_MS = 15 * 60 * 1000;
const UPDATE_AUTO_APPLY_MS = 5 * 60 * 1000;

const $ = (id) => document.getElementById(id);

let callApiPort =
  (typeof NL_CALL_API_PORT === "string" && NL_CALL_API_PORT.trim()) || "5090";
const shellNotes = [];
let backendToggleBusy = false;
let updateBusy = false;
/** @type {null | { version: string, sha256: string, source: string, packageUrl: string, deadline: number }} */
let pendingUpdate = null;
let autoApplyTimer = null;
let countdownTimer = null;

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

function note(msg, opts = {}) {
  const line = `[shell] ${new Date().toISOString()} ${msg}`;
  shellNotes.push(line);
  if (shellNotes.length > 80) shellNotes.shift();
  const el = $("updateMsg");
  if (el) el.textContent = msg;
  const st = $("stUpdate");
  if (st) st.textContent = msg;
  // Never await disk logging — a stuck PowerShell log write blocked update checks.
  if (opts.log !== false) appendShellLog(line).catch(() => {});
}

async function appendShellLog(line) {
  const abs = toAbs(SHELL_LOG_REL);
  const parent = abs.replace(/[/\\][^/\\]+$/, "");
  try {
    await Neutralino.filesystem.createDirectory(parent);
  } catch {
    /* exists */
  }
  let prev = "";
  try {
    prev = await Neutralino.filesystem.readFile(abs);
  } catch {
    prev = "";
  }
  let next = `${prev}${line}\n`;
  const lines = next.split(/\r?\n/);
  if (lines.length > LOG_UI_MAX_LINES + 50) {
    next = `${lines.slice(-(LOG_UI_MAX_LINES)).join("\n")}\n`;
  }
  await Neutralino.filesystem.writeFile(abs, next);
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

function lastLogLines(text, maxLines) {
  const lines = String(text || "").split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (lines.length <= maxLines) return lines.join("\n");
  return lines.slice(lines.length - maxLines).join("\n");
}

async function readLogTail(rel, maxLines) {
  let size = 0;
  try {
    const st = await Neutralino.filesystem.getStats(toAbs(rel));
    size = Number(st.size || 0);
  } catch {
    return "";
  }
  if (!Number.isFinite(size) || size <= 0) return "";
  if (size <= LOG_READ_WHOLE_MAX_BYTES) {
    return lastLogLines(await readText(rel, ""), maxLines);
  }
  const p = psLiteral(toAbs(rel));
  try {
    const res = await exec(
      `powershell -NoProfile -Command "$p=${p}; if (Test-Path -LiteralPath $p) { Get-Content -LiteralPath $p -Tail ${maxLines} -Encoding utf8 -ErrorAction SilentlyContinue }"`,
    );
    return String(res.stdOut || "");
  } catch {
    return "";
  }
}

let refreshLogsBusy = false;

async function refreshLogs() {
  if (refreshLogsBusy) return;
  refreshLogsBusy = true;
  try {
    const backend = await readLogTail(LOG_REL, LOG_UI_MAX_LINES);
    const shell = await readLogTail(SHELL_LOG_REL, LOG_UI_MAX_LINES);
    const parts = [];
    if (shellNotes.length) parts.push(shellNotes.join("\n"));
    if (shell.trim()) parts.push(shell.trim());
    if (backend.trim()) parts.push(backend.trim());
    const view = $("logView");
    if (!view) return;
    const text =
      lastLogLines(parts.join("\n\n---\n\n"), LOG_UI_MAX_LINES) ||
      "(no log file yet — turn Backend on)";
    if (view.textContent !== text) {
      view.textContent = text;
      view.scrollTop = view.scrollHeight;
    }
  } finally {
    refreshLogsBusy = false;
  }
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

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(1)} MB`;
}

function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function setInstallButtonVisible(show) {
  const btn = $("btnInstallUpdate");
  if (!btn) return;
  if (show) btn.removeAttribute("hidden");
  else btn.setAttribute("hidden", "");
}

function setUpdateBusyUi(busy) {
  const check = $("btnCheckUpdate");
  const install = $("btnInstallUpdate");
  if (check) check.disabled = !!busy;
  if (install && pendingUpdate && !busy) install.disabled = false;
  if (install && busy) install.disabled = true;
}

function clearAutoApplyTimers() {
  if (autoApplyTimer) {
    clearTimeout(autoApplyTimer);
    autoApplyTimer = null;
  }
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function refreshPendingUpdateMessage() {
  if (!pendingUpdate) return;
  const left = pendingUpdate.deadline - Date.now();
  const ver = pendingUpdate.version || pendingUpdate.sha256.slice(0, 12);
  if (left <= 0) {
    note(`Update ${ver} ready — installing…`, { log: false });
    return;
  }
  note(
    `Update ${ver} downloaded. Relaunch now, or auto in ${formatCountdown(left)}.`,
    { log: false },
  );
}

function armAutoApply() {
  clearAutoApplyTimers();
  if (!pendingUpdate) return;
  pendingUpdate.deadline = Date.now() + UPDATE_AUTO_APPLY_MS;
  setInstallButtonVisible(true);
  setUpdateBusyUi(false);
  const ver = pendingUpdate.version || pendingUpdate.sha256.slice(0, 12);
  note(
    `Update ${ver} ready. Click Relaunch & install, or wait 5 minutes for auto install.`,
  );
  refreshPendingUpdateMessage();
  countdownTimer = setInterval(() => {
    if (!pendingUpdate) {
      clearAutoApplyTimers();
      return;
    }
    refreshPendingUpdateMessage();
  }, 1000);
  autoApplyTimer = setTimeout(() => {
    applyPreparedUpdate().catch((err) =>
      note(`Auto-install failed: ${err.message || err}`),
    );
  }, UPDATE_AUTO_APPLY_MS);
}

async function readRemoteSize(url) {
  try {
    const res = await exec(
      `curl.exe -sS -m 15 -L -I ${quoteCmd(url)}`,
    );
    const headers = String(res.stdOut || "");
    const match = headers.match(/content-length:\s*(\d+)/i);
    const n = match ? parseInt(match[1], 10) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

async function downloadToFile(url, destAbs, onProgress) {
  const doneAbs = `${destAbs}.done`;
  const progressCb = typeof onProgress === "function" ? onProgress : null;
  await exec(
    `powershell -NoProfile -Command "Remove-Item -Force ${quoteCmd(destAbs)},${quoteCmd(doneAbs)} -ErrorAction SilentlyContinue"`,
  );
  const total = await readRemoteSize(url);
  if (progressCb) progressCb(0, total);

  const runner = joinPath(appDir(), "_update_download.ps1");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$url = ${psLiteral(url)}`,
    `$out = ${psLiteral(destAbs)}`,
    `$done = ${psLiteral(doneAbs)}`,
    "try {",
    "  $dir = Split-Path -Parent $out",
    "  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }",
    "  & curl.exe -fsS -L --connect-timeout 20 --max-time 1800 -o $out $url",
    "  if ($LASTEXITCODE -ne 0) { throw \"curl exit $LASTEXITCODE\" }",
    "  if (-not (Test-Path -LiteralPath $out)) { throw 'file missing after download' }",
    "  Set-Content -LiteralPath $done -Value 'ok' -Encoding ascii",
    "} catch {",
    "  Set-Content -LiteralPath $done -Value (\"err:\" + $_.Exception.Message) -Encoding utf8",
    "}",
  ].join("\r\n");
  await writeText("_update_download.ps1", script);
  await exec(`powershell -NoProfile -File ${quoteCmd(runner)}`, {
    background: true,
  });

  const started = Date.now();
  while (Date.now() - started < 30 * 60 * 1000) {
    let doneText = "";
    try {
      doneText = String(await Neutralino.filesystem.readFile(doneAbs)).trim();
    } catch {
      doneText = "";
    }
    if (doneText) {
      if (doneText.toLowerCase().startsWith("err:")) {
        throw new Error(doneText.slice(4).trim() || "Download failed");
      }
      break;
    }
    let size = 0;
    try {
      const st = await Neutralino.filesystem.getStats(destAbs);
      size = Number(st.size || 0);
    } catch {
      size = 0;
    }
    if (progressCb) progressCb(size, total);
    await new Promise((r) => setTimeout(r, 700));
  }

  let finalDone = "";
  try {
    finalDone = String(await Neutralino.filesystem.readFile(doneAbs)).trim();
  } catch {
    finalDone = "";
  }
  if (!finalDone) throw new Error("Download timed out");
  if (finalDone.toLowerCase().startsWith("err:")) {
    throw new Error(finalDone.slice(4).trim() || "Download failed");
  }
  if (!(await pathExists(destAbs))) {
    throw new Error("Download failed: file missing");
  }
  if (progressCb) {
    try {
      const st = await Neutralino.filesystem.getStats(destAbs);
      progressCb(Number(st.size || 0), total || Number(st.size || 0));
    } catch {
      /* ignore */
    }
  }
  try {
    await Neutralino.filesystem.remove(doneAbs);
  } catch {
    /* ignore */
  }
  try {
    await Neutralino.filesystem.remove(runner);
  } catch {
    /* ignore */
  }
}

/** Load HTTPS text via curl — webview fetch is blocked without CORS. */
async function fetchTextUrl(url) {
  const res = await exec(`curl.exe -fsS -m 20 -L ${quoteCmd(url)}`);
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
  return checkForUpdates();
}

async function prepareUpdatePackage(manifest, remoteHash, packageUrl) {
  const staging = joinPath(appDir(), "_update_staging");
  const zipPath = joinPath(appDir(), "_update_package.zip");
  const version = String(manifest.version || "new");

  await note(`Update available: ${version}. Downloading…`);
  await exec(
    `powershell -NoProfile -Command "Remove-Item -Recurse -Force ${quoteCmd(staging)} -ErrorAction SilentlyContinue"`,
  );

  await downloadToFile(packageUrl, zipPath, (loaded, total) => {
    if (total > 0) {
      const pct = Math.min(100, Math.round((loaded / total) * 100));
      note(
        `Downloading ${version}: ${formatBytes(loaded)} / ${formatBytes(total)} (${pct}%)`,
        { log: false },
      );
    } else {
      note(`Downloading ${version}: ${formatBytes(loaded)}…`, { log: false });
    }
  });

  await note(`Verifying ${version}…`);
  const got = await fileSha256(zipPath);
  if (got !== remoteHash) {
    throw new Error(`Hash mismatch (got ${got.slice(0, 12)}…)`);
  }

  await note(`Unpacking ${version}…`);
  await exec(
    `powershell -NoProfile -Command "New-Item -ItemType Directory -Force -Path ${quoteCmd(staging)} | Out-Null; Expand-Archive -Path ${quoteCmd(zipPath)} -DestinationPath ${quoteCmd(staging)} -Force"`,
  );

  const list = await exec(
    `powershell -NoProfile -Command "$i=Get-ChildItem -Force ${quoteCmd(staging)}; if ($i.Count -eq 1 -and $i[0].PSIsContainer) { $i[0].FullName } else { '' }"`,
  );
  const inner = String(list.stdOut || "").trim();
  const source = inner || staging;

  const stagedState = {
    sha256: remoteHash,
    version,
    url: packageUrl,
    checkedAt: new Date().toISOString(),
    staged: true,
  };
  await Neutralino.filesystem.writeFile(
    joinPath(source, STATE_FILE),
    JSON.stringify(stagedState, null, 2),
  );

  pendingUpdate = {
    version,
    sha256: remoteHash,
    source,
    packageUrl,
    deadline: Date.now() + UPDATE_AUTO_APPLY_MS,
  };
  armAutoApply();
  return true;
}

async function applyPreparedUpdate() {
  if (!pendingUpdate) {
    await note("No update ready to install");
    return false;
  }
  if (updateBusy) return false;
  updateBusy = true;
  clearAutoApplyTimers();
  setUpdateBusyUi(true);

  const { source, version, sha256, packageUrl } = pendingUpdate;
  try {
    const newState = {
      sha256,
      version,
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
      'del /f /q "%APPDIR%\\_update_package.zip.done" >nul 2>&1',
      'del /f /q "%APPDIR%\\_update_download.ps1" >nul 2>&1',
      'rmdir /s /q "%APPDIR%\\_update_staging" >nul 2>&1',
      'start "" "%APPDIR%\\telefon.exe"',
      'del "%~f0"',
    ].join("\r\n");
    await Neutralino.filesystem.writeFile(applyCmd, script);
    await note(`Installing ${version || "update"} and restarting…`);
    await exec(`cmd /c start "" ${quoteCmd(applyCmd)}`, { background: true });
    await Neutralino.app.exit();
    return true;
  } catch (err) {
    updateBusy = false;
    setUpdateBusyUi(false);
    armAutoApply();
    await note(`Install failed: ${err.message || err}`);
    return false;
  }
}

async function checkForUpdates() {
  if (updateBusy) {
    // Previous check can get stuck on a hung network call — allow a manual retry.
    updateBusy = false;
    setUpdateBusyUi(false);
    await note("Retrying update check…");
  }
  if (pendingUpdate) {
    setInstallButtonVisible(true);
    refreshPendingUpdateMessage();
    return true;
  }

  updateBusy = true;
  setUpdateBusyUi(true);
  try {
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
      setInstallButtonVisible(false);
      return false;
    }

    return await prepareUpdatePackage(manifest, remoteHash, packageUrl);
  } catch (err) {
    await note(`Update failed: ${err.message || err}`);
    return false;
  } finally {
    updateBusy = false;
    setUpdateBusyUi(false);
    if (pendingUpdate) setInstallButtonVisible(true);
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

function currentAppVersion() {
  const fromNeu =
    (typeof NL_APPVERSION === "string" && NL_APPVERSION.trim()) ||
    (typeof NL_APP_VERSION === "string" && NL_APP_VERSION.trim()) ||
    "";
  return fromNeu || "1.0.8";
}

function showAppVersion() {
  const el = $("appVersion");
  if (!el) return;
  const v = currentAppVersion();
  el.textContent = v ? `v${v.replace(/^v/i, "")}` : "";
}

async function init() {
  if (!(await enforceSingleShellInstance())) return;

  showAppVersion();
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
  $("btnCheckUpdate").addEventListener("click", () =>
    checkForUpdates().catch((e) => note(String(e.message || e))),
  );
  $("btnInstallUpdate").addEventListener("click", () =>
    applyPreparedUpdate().catch((e) => note(String(e.message || e))),
  );
  setInstallButtonVisible(false);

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

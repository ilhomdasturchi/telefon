/* global Neutralino, NL_PATH, NL_OS, NL_DEFAULT_UPDATE_URL, NL_CALL_API_PORT */

const FALLBACK_UPDATE_URL = "https://marvar.id/media/telefon/telefon.exe";
const DEFAULT_UPDATE_URL =
  (typeof NL_DEFAULT_UPDATE_URL === "string" && NL_DEFAULT_UPDATE_URL.trim()) ||
  FALLBACK_UPDATE_URL;

const STORAGE_UPDATE = "updateUrl";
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

async function startBackend() {
  const exe = toAbs(BACKEND_EXE);
  if (!(await pathExists(exe))) {
    throw new Error(`Missing ${BACKEND_EXE} in ${appDir()}`);
  }
  if (await isBackendRunning()) {
    await note("Backend already running");
    return;
  }

  await note(`Starting ${exe}`);
  // Prefer spawnProcess (tracks child); fallback to cmd start
  try {
    await Neutralino.os.spawnProcess(`${quoteCmd(exe)} --no-autostart`, appDir());
  } catch (err) {
    await note(`spawnProcess failed (${err.message || err}); trying cmd start`);
    await exec(
      `cmd /c start "AiPhone" /D ${quoteCmd(appDir())} ${quoteCmd(exe)} --no-autostart`,
      { background: true },
    );
  }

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
}

async function stopBackend() {
  if (NL_OS !== "Windows") return;
  await note("Stopping AiPhone.exe");
  await exec(`taskkill /IM AiPhone.exe /F`);
}

async function fetchStatus() {
  const ports = Array.from(
    new Set([String(callApiPort), "5090", "8088"].filter(Boolean)),
  );
  for (const port of ports) {
    for (const path of ["/api/status", "/api/health"]) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, { cache: "no-store" });
        if (!res.ok) continue;
        const body = await res.json();
        callApiPort = String(body.callApiPort || port);
        return body;
      } catch {
        /* try next */
      }
    }
  }
  return null;
}

function setBadge(running) {
  const el = $("backendBadge");
  el.textContent = running ? "Backend on" : "Backend off";
  el.className = `badge ${running ? "badge-on" : "badge-off"}`;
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
    $("stPhone").textContent = st.registered
      ? `registered (${st.extension || "101"})`
      : `waiting (${st.extension || "101"})`;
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
  view.textContent = parts.join("\n\n---\n\n") || "(no log file yet — click Enable)";
  view.scrollTop = view.scrollHeight;
}

async function clearLogs() {
  shellNotes.length = 0;
  await writeText(LOG_REL, "");
  await writeText(SHELL_LOG_REL, "");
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

async function setAutostart(enabled) {
  if (NL_OS !== "Windows") return;
  const exe = joinPath(appDir(), "telefon.exe");
  if (enabled) {
    await exec(
      `reg add "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" /v Telefon /t REG_SZ /d ${quoteCmd(exe)} /f`,
    );
    await note("Autostart enabled");
  } else {
    await exec(`reg delete "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" /v Telefon /f`);
    await note("Autostart disabled");
  }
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
    const res = await fetch(manifestUrl, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    manifest = await res.json();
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
      "timeout /t 2 /nobreak >nul",
      "taskkill /IM telefon.exe /F >nul 2>&1",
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
  try {
    await Neutralino.os.setTray({
      icon: "/resources/icons/appIcon.png",
      menuItems: [
        { id: "show", text: "Show Telefon" },
        { id: "sep", text: "-" },
        { id: "quit", text: "Quit shell (keep backend)" },
        { id: "quitAll", text: "Quit shell + backend" },
      ],
    });
  } catch (err) {
    await note(`Tray unavailable: ${err.message || err}`);
  }

  await Neutralino.events.on("trayMenuItemClicked", async (ev) => {
    const id = ev && ev.detail && ev.detail.id;
    if (id === "show") {
      await Neutralino.window.show();
      await Neutralino.window.focus();
    } else if (id === "quit") {
      await Neutralino.app.exit();
    } else if (id === "quitAll") {
      await stopBackend();
      await Neutralino.app.exit();
    }
  });

  await Neutralino.events.on("windowClose", async () => {
    await Neutralino.window.hide();
  });
}

async function init() {
  await Neutralino.init();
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
    $("chkAutostart").checked = await getAutostartEnabled();
  } catch {
    $("chkAutostart").checked = false;
  }

  $("btnEnable").addEventListener("click", async () => {
    try {
      await startBackend();
    } catch (err) {
      await note(String(err.message || err));
    }
    await refreshStatus();
    await refreshLogs();
  });
  $("btnDisable").addEventListener("click", async () => {
    await stopBackend();
    await refreshStatus();
    await refreshLogs();
  });
  $("btnSaveIp").addEventListener("click", () =>
    saveIpAndRestart().catch((e) => note(String(e.message || e))),
  );
  $("btnReloadIp").addEventListener("click", () => loadEnvIntoForm().then(refreshStatus));
  $("btnRefreshLogs").addEventListener("click", () => refreshLogs());
  $("btnClearLogs").addEventListener("click", () => clearLogs());
  $("chkAutostart").addEventListener("change", async (ev) => {
    await setAutostart(!!ev.target.checked);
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
    checkForUpdates({ apply: true }).catch((e) => note(String(e.message || e)));
  }, 5000);
  setInterval(() => {
    checkForUpdates({ apply: true }).catch(() => {});
  }, UPDATE_POLL_MS);
}

Neutralino.events.on("ready", init);

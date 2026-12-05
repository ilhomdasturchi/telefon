# Backend Toggle Switch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace header Enable/Disable buttons with one toggle switch synced to backend running state.

**Architecture:** Checkbox with `role="switch"` in header; CSS slide toggle; `change` handler calls existing `startBackend`/`stopBackend`; `setBadge`/`refreshStatus` keep `checked` in sync; disable during in-flight ops.

**Tech Stack:** Neutralino shell, plain HTML/CSS/JS in `desktop/resources`.

## Global Constraints

- Keep `#backendBadge` behavior and styling.
- Reuse `startBackend` / `stopBackend` / `isBackendRunning` — no process-logic changes.
- Match existing accent/ok/off CSS variables.

---

### Task 1: Markup + CSS + JS wiring

**Files:**
- Modify: `desktop/resources/index.html` (header `top-actions`)
- Modify: `desktop/resources/styles/app.css` (toggle styles)
- Modify: `desktop/resources/js/app.js` (`setBadge`, `init` listeners)

- [x] **Step 1:** Replace `#btnEnable` / `#btnDisable` with `<input type="checkbox" id="chkBackend" role="switch" aria-label="Backend">`
- [x] **Step 2:** Add `.switch` CSS (track + thumb) using `--accent` / `--line`
- [x] **Step 3:** Sync `#chkBackend.checked` in `setBadge(running)`; skip sync while `backendToggleBusy`
- [x] **Step 4:** Replace Enable/Disable click handlers with `chkBackend` `change` → start/stop, set busy/disabled
- [x] **Step 5:** `build_exe.ps1 -ShellOnly -SkipUpload` (SFTP hung; skipped)
- [ ] **Step 6:** Manual check: flip switch → badge + backend match

---

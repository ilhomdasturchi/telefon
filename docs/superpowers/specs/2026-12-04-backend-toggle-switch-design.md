# Backend toggle switch

## Goal

Replace header **Enable** / **Disable** buttons with one on/off toggle. Keep the existing **Backend on/off** badge.

## Behavior

- Switch **on** → `startBackend()` (same as Enable today)
- Switch **off** → `stopBackend()` (same as Disable today)
- `refreshStatus()` keeps switch `checked` in sync with `isBackendRunning()`
- While start/stop is in flight, switch is `disabled` to prevent double-flips
- Badge styling and polling interval stay unchanged

## UI

Header `top-actions`:

1. `#backendBadge` (unchanged)
2. `<input type="checkbox" id="chkBackend" role="switch">` styled as a toggle (CSS)

Remove `#btnEnable` and `#btnDisable`.

## Files

- `desktop/resources/index.html` — markup
- `desktop/resources/styles/app.css` — toggle styles
- `desktop/resources/js/app.js` — wire `change` + sync in `refreshStatus` / `setBadge`

## Out of scope

- Autostart checkbox
- Backend process logic beyond existing start/stop helpers

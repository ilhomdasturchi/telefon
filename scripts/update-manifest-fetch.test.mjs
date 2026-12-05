import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const MANIFEST_URL = "https://marvar.id/media/telefon/update.json";

function fetchTextViaPowerShell(url) {
  const quoted = `"${String(url).replace(/"/g, "")}"`;
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `(Invoke-WebRequest -Uri ${quoted} -UseBasicParsing).Content`,
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) {
    throw new Error((r.stderr || r.stdout || `exit ${r.status}`).trim());
  }
  return String(r.stdout || "")
    .replace(/^\uFEFF/, "")
    .trim();
}

test("marvar update.json has no CORS header (webview fetch fails)", async () => {
  const res = await fetch(MANIFEST_URL, { cache: "no-store" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), null);
});

test("PowerShell can load update.json (native path used by shell)", () => {
  const text = fetchTextViaPowerShell(MANIFEST_URL);
  const manifest = JSON.parse(text);
  assert.match(String(manifest.sha256 || ""), /^[a-f0-9]{64}$/i);
  assert.match(String(manifest.url || ""), /^https?:\/\//i);
});

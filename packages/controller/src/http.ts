import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Controller } from "./controller";

/**
 * Status endpoint (M5): GET /api/status (JSON) and a small live dashboard on GET /.
 */
export async function startStatusServer(controller: Controller, port: number): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url === "/api/status") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(controller.status(), null, 2));
    } else if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    } else if (req.url === "/" || req.url === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(DASHBOARD);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(port, resolve));
  const { port: actual } = server.address() as AddressInfo;
  return { url: `http://localhost:${actual}`, server, close: () => new Promise((r) => server.close(() => r())) };
}

const DASHBOARD = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>MediBox rollout controller</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { --fg:#1d1d1f; --muted:#6e6e73; --line:#e3e3e8; --bg:#fafafa;
          --blue:#0a66c2; --green:#1a7f37; --amber:#b35900; --red:#c62828; --gray:#8a8a8e; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color:var(--fg); background:var(--bg); }
  main { max-width: 1040px; margin: 0 auto; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 28px 0 8px; }
  .sub { color: var(--muted); }
  code { font: 12.5px ui-monospace, SFMono-Regular, Consolas, monospace; }
  .card { background:#fff; border:1px solid var(--line); border-radius:8px; padding:16px; }
  .row { display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
  .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; font-weight:600; color:#fff; background:var(--gray); }
  .RUNNING,.updating { background:var(--blue); } .COMPLETED,.success { background:var(--green); }
  .PAUSED,.offline { background:var(--amber); } .ABORTED,.failed { background:var(--red); }
  .SUPERSEDED,.waiting,.unknown,.untouched { background:var(--gray); }
  .waves { display:flex; gap:6px; margin-top:12px; }
  .wave { padding:4px 12px; border-radius:6px; border:1px solid var(--line); color:var(--muted); }
  .wave.done { border-color:var(--green); color:var(--green); } .wave.now { border-color:var(--blue); color:var(--blue); font-weight:600; }
  .wave.stop { border-color:var(--red); color:var(--red); font-weight:600; }
  .reason { margin-top:10px; }
  table { width:100%; border-collapse:collapse; background:#fff; border:1px solid var(--line); border-radius:8px; overflow:hidden; }
  th, td { text-align:left; padding:8px 12px; border-bottom:1px solid var(--line); }
  th { font-size:12px; color:var(--muted); font-weight:600; background:#f4f4f6; }
  tr:last-child td { border-bottom:0; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:6px; background:var(--gray); }
  .dot.on { background:var(--green); } .dot.off { background:var(--red); }
  .events { list-style:none; margin:0; padding:0; }
  .events li { padding:6px 0; border-bottom:1px solid var(--line); }
  .events li:last-child { border-bottom:0; }
  .time { color:var(--muted); font-variant-numeric: tabular-nums; margin-right:8px; }
  .error { border-color: var(--red); color: var(--red); }
</style>
</head>
<body>
<main>
  <h1>MediBox rollout controller</h1>
  <div class="sub" id="git">connecting …</div>
  <div id="validation"></div>
  <h2>Rollout</h2>
  <div class="card" id="rollout">–</div>
  <h2>Devices</h2>
  <table>
    <thead><tr><th>Device</th><th>Group / wave</th><th>Connection</th><th>Firmware</th><th>Device state</th><th>In this rollout</th></tr></thead>
    <tbody id="devices"></tbody>
  </table>
  <h2>Events</h2>
  <div class="card"><ul class="events" id="events"></ul></div>
  <h2>Previous rollouts</h2>
  <table><thead><tr><th>Rollout</th><th>Result</th><th>Finished</th><th>Reason</th></tr></thead><tbody id="history"></tbody></table>
</main>
<script>
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;" }[c]));
const t = (ms) => ms ? new Date(ms).toLocaleTimeString() : "–";
async function refresh() {
  let s;
  try { s = await (await fetch("/api/status", { cache: "no-store" })).json(); }
  catch { document.getElementById("git").textContent = "controller not reachable"; return; }
  const g = s.git;
  document.getElementById("git").innerHTML = g.commit
    ? \`Git <code>\${esc(g.commit.slice(0,7))}</code> “\${esc(g.subject)}” · <code>\${esc(g.fleetPath)}/</code> on <code>\${esc(g.branch)}</code> · target <b>\${esc(s.target ?? "–")}</b> · synced \${t(g.lastSyncAt)}\${g.error ? " · <span style='color:var(--red)'>sync error: " + esc(g.error) + "</span>" : ""}\`
    : "waiting for the first Git sync …";
  document.getElementById("validation").innerHTML = s.validation.ok ? "" :
    \`<div class="card error" style="margin-top:12px"><b>Latest commit is invalid – not rolled out:</b><br>\${s.validation.errors.map(e => esc(e.file + ": " + e.message)).join("<br>")}</div>\`;
  const r = s.rollout;
  if (!r) { document.getElementById("rollout").textContent = "no rollout yet"; }
  else {
    const waves = r.waves.map((w, i) => {
      const cls = r.state === "COMPLETED" || i < r.wave ? "done" : i === r.wave ? (r.state === "ABORTED" ? "stop" : "now") : "";
      return \`<span class="wave \${cls}">\${i + 1}. \${esc(w)}</span>\`;
    }).join("");
    document.getElementById("rollout").innerHTML = \`
      <div class="row"><span class="badge \${r.state}">\${r.state}</span><b><code>\${esc(r.rolloutId)}</code></b>
      <span class="sub">started \${t(r.startedAt)} · deadline \${r.healthDeadlineSeconds}s per wave · abort at \${r.failureThreshold} failed device(s)</span></div>
      <div class="waves">\${waves}</div>
      \${r.reason ? \`<div class="reason">\${esc(r.reason)}</div>\` : ""}\`;
    document.getElementById("events").innerHTML = r.events.slice().reverse()
      .map(e => \`<li><span class="time">\${t(e.at)}</span>\${esc(e.text)}</li>\`).join("");
  }
  document.getElementById("devices").innerHTML = s.devices.map(d => \`<tr>
    <td><b>\${esc(d.deviceId)}</b></td>
    <td>\${esc(d.group)}\${d.wave ? " · wave " + d.wave : ""}</td>
    <td><span class="dot \${d.online === true ? "on" : d.online === false ? "off" : ""}"></span>\${d.online === true ? "online" : d.online === false ? "offline" : "–"}</td>
    <td><code>\${esc(d.fwVersion ?? "–")}</code></td>
    <td>\${esc(d.deviceState ?? "–")}\${d.reason ? " <span class='sub'>(" + esc(d.reason) + ")</span>" : ""}</td>
    <td><span class="badge \${d.health}">\${d.health}</span></td></tr>\`).join("");
  document.getElementById("history").innerHTML = s.history.length ? s.history.map(h => \`<tr>
    <td><code>\${esc(h.rolloutId)}</code></td><td><span class="badge \${h.state}">\${h.state}</span></td>
    <td>\${t(h.finishedAt)}</td><td class="sub">\${esc(h.reason)}</td></tr>\`).join("") : "<tr><td colspan='4' class='sub'>none</td></tr>";
}
refresh(); setInterval(refresh, 1500);
</script>
</body>
</html>`;

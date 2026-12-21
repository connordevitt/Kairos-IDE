// Launch smoke probe (WP14). Probe builds inject this into the workbench
// webview at document start; it never ships in a default build. It reports
// one JSON line per step through probe_report, then a final "done" line.
(() => {
  if (window.__kairosLaunchProbe) return;
  window.__kairosLaunchProbe = true;
  const run = async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const report = (step, body) => invoke("probe_report", { report: JSON.stringify({ step, ...body }) });
    const attempt = async (command, args) => {
      try {
        return { ok: true, value: await invoke(command, args) };
      } catch (error) {
        return { ok: false, error };
      }
    };
    // KAI-330: the window File > New Window opened (src/menu.rs presses the item) reports once, after
    // its first paint: that it may call the app commands, and which kairosd answers it.
    const label = window.__TAURI_INTERNALS__.metadata.currentWebview.label;
    if (label !== "workbench") {
      // The status bar says this only once the window's own connection loaded the task list.
      const loaded = () => /Coordinator ready · \d+ open tasks?[^\n]*/.exec(document.body.innerText)?.[0] ?? null;
      for (let waited = 0; loaded() === null && waited < 20000; waited += 100) await new Promise((done) => setTimeout(done, 100));
      await report("second_window", {
        label,
        statusBar: loaded(),
        security: await attempt("security_report"),
        ungranted: await attempt("plugin:app|version"),
        daemon: await attempt("daemon_status"),
      });
      return;
    }
    let cspBlocksEval = false;
    try {
      // The probe must call eval to prove the CSP blocks it (M13 section 9.1); probe builds only.
      // oxlint-disable-next-line no-eval
      (0, eval)("1");
    } catch {
      cspBlocksEval = true;
    }
    await report("page", {
      origin: location.origin,
      cspBlocksEval,
      tauriGlobalAbsent: typeof window.__TAURI__ === "undefined",
      nodeGlobalsAbsent: typeof require === "undefined" && typeof process === "undefined" && typeof module === "undefined",
    });
    await report("security_report", await attempt("security_report"));
    await report("ungranted_plugin", await attempt("plugin:app|version"));
    await report("daemon_status", await attempt("daemon_status"));
    await report("daemon_ensure_started", await attempt("daemon_ensure_started"));
    // Read back until the cold-start mark appears (index.html calls window_ready
    // once #root has content), for up to 10 s; the smoke judges the value.
    let final = await attempt("security_report");
    for (let waited = 0; final.ok && final.value.firstPaintMs == null && waited < 10000; waited += 100) {
      await new Promise((done) => setTimeout(done, 100));
      final = await attempt("security_report");
    }
    await report("security_report_final", final);
    await report("done", {});
  };
  const start = () => run().catch((error) => window.__TAURI_INTERNALS__.invoke("probe_report", { report: JSON.stringify({ step: "error", error: String(error) }) }));
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();

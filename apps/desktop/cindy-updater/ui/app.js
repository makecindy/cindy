const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const copy = window.updaterCopy(navigator.language);

const INDETERMINATE_PHASES = new Set(["waiting", "launching", "requesting_elevation"]);
const retryCopy = window.retryCopy(navigator.language);

const els = {
  title: document.getElementById("title"),
  details: document.getElementById("error-details"),
  detailsLabel: document.getElementById("error-details-label"),
  diagnostic: document.getElementById("error-diagnostic"),
  chip: document.getElementById("phase-chip"),
  btnMinimize: document.getElementById("btn-minimize"),
  message: document.getElementById("message"),
  fill: document.getElementById("progress-fill"),
  track: document.getElementById("progress-track"),
  errorBar: document.getElementById("error-bar"),
  errorText: document.getElementById("error-text"),
  btnRetry: document.getElementById("btn-retry"),
  btnLog: document.getElementById("btn-log"),
  btnQuit: document.getElementById("btn-quit"),
};

els.btnRetry.textContent = retryCopy.retry;
document.title = copy.title;
document.documentElement.lang = copy.locale;
els.title.textContent = copy.title;
els.chip.textContent = copy.waiting;
els.btnMinimize.title = copy.minimize;
els.btnMinimize.ariaLabel = copy.minimize;
els.message.textContent = copy.waitingMessage;
els.btnLog.textContent = copy.log;
els.btnQuit.textContent = copy.close;
els.detailsLabel.textContent = copy.details;

let retrying = false;
let canRetry = false;

function applyStatus(payload) {
  const phase = payload.phase || "waiting";
  els.chip.textContent = copy[phase] || copy.waiting;
  els.chip.className = `chip phase-${phase}`;
  els.message.textContent = window.updaterMessage(copy, { ...payload, phase });
  els.details.hidden = true;
  els.diagnostic.textContent = "";

  if (phase === "failed") {
    els.track.hidden = true;
    els.errorBar.hidden = !payload.error;
    els.errorText.textContent = payload.error ? retryCopy[payload.error] || copy.failureAdvice : "";
    els.details.hidden = !payload.error || Boolean(retryCopy[payload.error]);
    els.diagnostic.textContent = els.details.hidden ? "" : payload.error;
  } else {
    els.track.hidden = false;
    els.errorBar.hidden = true;
    if (INDETERMINATE_PHASES.has(phase)) {
      els.fill.dataset.state = "indeterminate";
      els.fill.style.width = "";
    } else {
      els.fill.dataset.state = "determinate";
      const raw = typeof payload.progress === "number" && payload.progress >= 0 ? payload.progress : 0;
      const pct = Math.min(100, Math.max(0, raw));
      const current = parseFloat(els.fill.style.width) || 0;
      if (pct < current) {
        els.fill.classList.add("no-transition");
        els.fill.style.width = `${pct}%`;
        void els.fill.offsetWidth;
        els.fill.classList.remove("no-transition");
      } else {
        els.fill.style.width = `${pct}%`;
      }
    }
  }

  els.btnQuit.hidden = phase !== "done" && phase !== "failed";
  retrying = false;
  canRetry = phase === "failed" && payload.can_retry === true;
  els.btnRetry.hidden = !canRetry;
  els.btnRetry.disabled = false;
}

els.btnMinimize.addEventListener("click", async () => {
  try {
    await window.__TAURI__.window.getCurrentWindow().minimize();
  } catch {
    console.error("minimize failed");
  }
});

els.btnRetry.addEventListener("click", async () => {
  if (retrying || !canRetry) return;

  retrying = true;
  els.btnRetry.hidden = true;
  els.btnRetry.disabled = true;
  els.btnQuit.hidden = true;

  try {
    await invoke("retry_update");
  } catch (err) {
    retrying = false;
    const code = String(err?.message || err);
    if (code === "archive_unavailable" || code === "unavailable") {
      canRetry = false;
    }
    els.btnRetry.hidden = !canRetry;
    els.btnRetry.disabled = false;
    els.btnQuit.hidden = false;
    els.errorBar.hidden = false;
    els.errorText.textContent = retryCopy[code] || retryCopy.spawn_failed;
  }
});

els.btnLog.addEventListener("click", () => {
  invoke("open_log_dir").catch((err) => {
    els.errorBar.hidden = false;
    els.errorText.textContent = String(err?.message || err);
  });
});

els.btnQuit.addEventListener("click", () => {
  invoke("quit_now");
});

(async () => {
  try {
    const initial = await invoke("get_status");
    applyStatus(initial);
  } catch (err) {
    console.error("get_status failed:", err);
  }
  await listen("update-status", (event) => applyStatus(event.payload));
})();

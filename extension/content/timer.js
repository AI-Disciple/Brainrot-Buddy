// On-page countdown (top-left corner) for timed sites. Plain content script: no imports, no page access.
// The background decides what is timed; this only draws it. Counts down locally and re-syncs when stored state changes.
(() => {
  const SYNC_MS = 60000; // fallback only; storage changes trigger a sync right away
  let host = null; // element holding the shadow root
  let label = null;
  let endsAt = 0; // 0 = nothing to show

  function format(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  let renderTimer = 0;
  let syncTimer = 0;

  function hide() {
    clearInterval(renderTimer);
    renderTimer = 0;
    if (host) host.remove();
    host = label = null;
  }

  function show() {
    if (host && host.isConnected) return;
    host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .t { position: fixed; top: 8px; left: 8px; z-index: 2147483647; pointer-events: none;
           font: 600 13px/1 system-ui, sans-serif; color: #fff; background: rgba(20, 20, 24, 0.78);
           padding: 6px 9px; border-radius: 8px; box-shadow: 0 1px 6px rgba(0, 0, 0, 0.35);
           font-variant-numeric: tabular-nums; }
      .t.low { background: rgba(190, 30, 30, 0.92); }`;
    label = document.createElement('div');
    label.className = 't';
    root.append(style, label);
    document.documentElement.append(host);
  }

  function render() {
    // An element in fullscreen already covers this overlay; hiding it explicitly keeps it from reappearing oddly.
    if (!endsAt || document.fullscreenElement) return hide();
    show();
    if (!renderTimer) renderTimer = setInterval(render, 1000);
    const left = endsAt - Date.now();
    label.textContent = format(left);
    label.classList.toggle('low', left < 60000);
  }

  // Reading the stored config here keeps pages quiet (no message, no worker wake-up) unless a timer can be shown.
  async function timerWanted() {
    const { config } = await chrome.storage.local.get('config');
    return config?.phase === 'locked' && config.showTimer !== false;
  }

  // A tab switch fires focus and visibilitychange together, and storage writes come in bursts: calls that arrive
  // while a sync runs collapse into one follow-up run instead of each reading storage and messaging the worker.
  let running = false;
  let again = false;
  async function sync() {
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        await syncOnce();
      } while (again);
    } finally {
      running = false;
    }
  }

  async function syncOnce() {
    if (document.visibilityState !== 'visible') return;
    try {
      if (!(await timerWanted())) {
        endsAt = 0;
        return render();
      }
      const res = await chrome.runtime.sendMessage({ type: 'timerInfo' });
      const t = res && res.ok ? res.timer : null;
      endsAt = t ? Date.now() + t.remainingMs : 0;
    } catch {
      endsAt = 0;
      // After a reload or removal chrome.runtime.id is gone: this orphaned script has nothing left to do.
      if (!chrome.runtime?.id) {
        clearInterval(syncTimer);
        syncTimer = 0;
        hide();
        return;
      }
    }
    render();
  }

  // Poll only while the tab is visible; hidden tabs stay idle.
  function schedule() {
    clearInterval(syncTimer);
    syncTimer = 0;
    if (document.visibilityState === 'visible') syncTimer = setInterval(sync, SYNC_MS);
  }
  document.addEventListener('visibilitychange', () => {
    // A hidden tab has nothing to redraw; sync() on return restarts the 1 s render interval.
    if (document.visibilityState !== 'visible') { clearInterval(renderTimer); renderTimer = 0; }
    schedule();
    sync();
  });
  window.addEventListener('focus', sync);
  document.addEventListener('fullscreenchange', render);
  // YouTube opens the next video without a page load; its own event says the page changed.
  document.addEventListener('yt-navigate-finish', sync);
  // The background writes usage/grants/config whenever the timed state may have changed.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && ['usage', 'grants', 'config', 'tracking'].some((k) => k in changes)) sync();
  });
  schedule();
  sync();
})();

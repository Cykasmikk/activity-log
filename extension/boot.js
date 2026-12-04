// The viewer's /api is answered by the extension's background worker. A page opened before the
// worker took control can't reach it, so wait for control (or reload once), then start the app.
(async () => {
  const sw = navigator.serviceWorker;
  if (!sw.controller) {
    await sw.ready;
    if (!sw.controller) await new Promise((r) => { sw.addEventListener('controllerchange', r, { once: true }); setTimeout(r, 1500); });
    if (!sw.controller) {
      if (!sessionStorage.getItem('al-reloaded')) { sessionStorage.setItem('al-reloaded', '1'); location.reload(); return; }
    }
  }
  sessionStorage.removeItem('al-reloaded');
  const s = document.createElement('script'); s.src = '/app.js'; document.body.append(s);
})();

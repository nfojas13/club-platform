// New versions of the app (vite.config.ts, registerType 'prompt'). registerSW.js registers the
// worker; this only watches it, and takes a waiting one into use when asked. Nothing here reloads
// by itself. The plugin's own helper is not used for that reason: once one tab accepts, it reloads
// every tab that showed the offer, and whatever was typed there is lost.

/** How often a tab that stays open asks for a new version. */
export const UPDATE_CHECK_MS = 15 * 60_000;
/** How long the new version is waited for before the page is reloaded anyway. */
export const ACTIVATE_WAIT_MS = 10_000;

/**
 * Calls `onReady` when a version other than the one in use is installed, and checks for one now and
 * then. Returns a function that stops.
 */
export function watchForUpdate(
  container: ServiceWorkerContainer,
  onReady: (registration: ServiceWorkerRegistration) => void,
): () => void {
  let stopped = false;
  const undo: (() => void)[] = [];

  // Resolves once a worker is active, so a first installation is never taken for a new version.
  void container.ready.then((registration) => {
    if (stopped) return;
    const follow = (worker: ServiceWorker | null) => {
      if (!worker) return;
      const changed = () => {
        if (worker.state === 'installed') onReady(registration);
      };
      worker.addEventListener('statechange', changed);
      undo.push(() => worker.removeEventListener('statechange', changed));
    };
    const found = () => follow(registration.installing);
    registration.addEventListener('updatefound', found);

    if (registration.waiting) onReady(registration);
    else follow(registration.installing);

    // Offline or the server restarting: the next check tries again.
    const check = () => void registration.update().catch(() => undefined);
    const timer = setInterval(check, UPDATE_CHECK_MS);
    window.addEventListener('online', check);
    check();

    undo.push(() => {
      registration.removeEventListener('updatefound', found);
      window.removeEventListener('online', check);
      clearInterval(timer);
    });
  });

  return () => {
    stopped = true;
    for (const stop of undo.splice(0)) stop();
  };
}

/** Takes the waiting version into use and then reloads this tab. Only ever on a person's request. */
export function applyUpdate(registration: ServiceWorkerRegistration, reload: () => void): void {
  const { waiting } = registration;
  // Another tab has already taken it into use.
  if (!waiting) return reload();
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    reload();
  };
  const timer = setTimeout(finish, ACTIVATE_WAIT_MS);
  // Not `controllerchange`: a tab the worker does not control yet (first visit) never gets one.
  waiting.addEventListener('statechange', () => {
    if (waiting.state === 'activated' || waiting.state === 'redundant') finish();
  });
  waiting.postMessage({ type: 'SKIP_WAITING' });
}

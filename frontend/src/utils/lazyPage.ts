import { lazy, type ComponentType } from 'react';

const RELOADED_AT_KEY = 'kk_chunk_reload_at';

/** At most one automatic reload in this time, so a chunk that stays
 * unavailable can't reload the page in a loop. */
export const RELOAD_INTERVAL_MS = 60_000;

/**
 * Reloads the page to pick up the current build. Returns false, without
 * reloading, when that can't help: it was just tried, or the browser is
 * offline (a reload would replace the app with the browser's error page).
 */
export function reloadForNewBuild(): boolean {
  if (!navigator.onLine) return false;
  try {
    const last = Number(sessionStorage.getItem(RELOADED_AT_KEY));
    if (Date.now() - last < RELOAD_INTERVAL_MS) return false;
    sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now()));
  } catch {
    // Without storage there is no way to tell a first try from a loop.
    return false;
  }
  window.location.reload();
  return true;
}

/**
 * React.lazy for a page. Every build names its chunks by content and a
 * deploy removes the old ones, so a tab opened before a deploy fails to load
 * a page it has not visited yet. The URL already points at that page, so
 * reloading opens it from the new build. When that doesn't help the import
 * fails as usual and PageBoundary offers a reload.
 */
export function lazyPage(load: () => Promise<{ default: ComponentType }>) {
  return lazy(async () => {
    try {
      return await load();
    } catch (error) {
      // Stay suspended until the reload replaces the page.
      if (reloadForNewBuild()) return new Promise<never>(() => {});
      throw error;
    }
  });
}

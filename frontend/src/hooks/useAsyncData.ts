import { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';

interface State<T> {
  /** The function this state belongs to; another one starts over. */
  load: () => Promise<T>;
  data: T | undefined;
  loading: boolean;
  error: unknown;
}

export interface AsyncData<T> {
  /** Undefined until the first successful answer. */
  data: T | undefined;
  /** A request is running: the first one or a refresh. */
  loading: boolean;
  /** Why the last request failed; null again after one that succeeds. */
  error: unknown;
  /** Asks again and keeps showing the current data meanwhile. Never rejects. */
  reload: () => Promise<void>;
  /** Changes the data in place, after the API confirmed a change. */
  update: (change: (data: T) => T) => void;
}

interface Options<T> {
  /** Keep the data while a new `load` runs, for paging. */
  keepPrevious?: boolean;
  /** Runs for every answer that is used, never after unmount. */
  onLoaded?: (data: T) => void;
}

/**
 * Loads data when the component mounts and whenever `load` changes, so wrap
 * `load` in `useCallback` with what it depends on.
 *
 * - Answers that arrive after unmount, or for an earlier `load`, are dropped.
 * - When requests overlap, an older answer never replaces a newer one.
 * - An `update` while a request runs drops that request's answer, which may
 *   be from before the change, and asks again.
 * - A failed refresh keeps the data and sets `error`.
 */
export function useAsyncData<T>(
  load: () => Promise<T>,
  { keepPrevious = false, onLoaded }: Options<T> = {},
): AsyncData<T> {
  const [state, setState] = useState<State<T>>({
    load,
    data: undefined,
    loading: true,
    error: null,
  });
  if (state.load !== load) {
    setState({
      load,
      data: keepPrevious ? state.data : undefined,
      loading: true,
      error: null,
    });
  }

  const loadRef = useRef(load);
  const onLoadedRef = useRef(onLoaded);
  // Requests are numbered. Answers up to `settled` are no longer wanted.
  const requests = useRef({
    mounted: false,
    newest: 0,
    settled: 0,
    hasData: false,
  });

  useEffect(() => {
    onLoadedRef.current = onLoaded;
  }, [onLoaded]);

  const start = useCallback(async () => {
    const r = requests.current;
    if (!r.mounted) return;
    const id = ++r.newest;
    await loadRef.current().then(
      (data) => {
        if (id <= r.settled) return;
        r.settled = id;
        r.hasData = true;
        setState((s) => ({
          ...s,
          data,
          error: null,
          loading: id !== r.newest,
        }));
        onLoadedRef.current?.(data);
      },
      (error: unknown) => {
        // A newer request is still running or has already answered.
        if (id !== r.newest || id <= r.settled) return;
        r.settled = id;
        setState((s) => ({ ...s, error, loading: false }));
      },
    );
  }, []);

  useEffect(() => {
    const r = requests.current;
    loadRef.current = load;
    r.mounted = true;
    void start();
    return () => {
      r.mounted = false;
      r.settled = r.newest;
      if (!keepPrevious) r.hasData = false;
    };
  }, [load, start, keepPrevious]);

  const reload = useCallback(() => {
    setState((s) => ({ ...s, loading: true }));
    return start();
  }, [start]);

  const update = useCallback(
    (change: (data: T) => T) => {
      setState((s) =>
        s.data === undefined ? s : { ...s, data: change(s.data) },
      );
      const r = requests.current;
      if (r.newest > r.settled || !r.hasData) {
        r.settled = r.newest;
        void reload();
      }
    },
    [reload],
  );

  return {
    data: state.data,
    loading: state.loading,
    error: state.error,
    reload,
    update,
  };
}

/** Whether a request failed because the thing it asks for isn't there. */
export function isNotFound(error: unknown): boolean {
  // 400 is what the API answers to an id that isn't one.
  const status = axios.isAxiosError(error) ? error.response?.status : undefined;
  return status === 404 || status === 400;
}

/** Reloads `ms` after each answer, for as long as `active` is true. */
export function useReloadWhile(
  active: boolean,
  {
    data,
    error,
    loading,
    reload,
  }: Pick<AsyncData<unknown>, 'data' | 'error' | 'loading' | 'reload'>,
  ms: number,
) {
  // Each answer brings a new `data` or `error`. `loading` alone won't do: when
  // React renders its start and end at once, it never changes.
  useEffect(() => {
    if (!active || loading) return;
    const timer = setTimeout(() => void reload(), ms);
    return () => clearTimeout(timer);
  }, [active, data, error, loading, reload, ms]);
}

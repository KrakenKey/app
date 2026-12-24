import { useRef, useCallback, useEffect, useMemo } from 'react';

export function usePolling<T>(
  pollFn: (id: T) => Promise<boolean>,
  intervalMs = 5000,
) {
  const timers = useRef<Map<T, ReturnType<typeof setInterval>>>(new Map());
  const mounted = useRef(false);

  const stop = useCallback((id: T) => {
    const timer = timers.current.get(id);
    if (timer) {
      clearInterval(timer);
      timers.current.delete(id);
    }
  }, []);

  const stopAll = useCallback(() => {
    timers.current.forEach((timer) => clearInterval(timer));
    timers.current.clear();
  }, []);

  const start = useCallback(
    (id: T) => {
      // A caller that was still waiting for the API when the page closed
      // would start a timer that nothing stops.
      if (!mounted.current || timers.current.has(id)) return;

      // One poll at a time: a slow answer must not arrive after a newer one.
      let busy = false;
      const timer = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          const shouldStop = await pollFn(id);
          if (shouldStop) {
            stop(id);
          }
        } catch {
          stop(id);
        } finally {
          busy = false;
        }
      }, intervalMs);

      timers.current.set(id, timer);
    },
    [pollFn, intervalMs, stop],
  );

  const isPolling = useCallback((id: T) => timers.current.has(id), []);

  useEffect(() => {
    const currentTimers = timers.current;
    mounted.current = true;
    return () => {
      mounted.current = false;
      currentTimers.forEach((timer) => clearInterval(timer));
      currentTimers.clear();
    };
  }, []);

  return useMemo(
    () => ({ start, stop, stopAll, isPolling }),
    [start, stop, stopAll, isPolling],
  );
}

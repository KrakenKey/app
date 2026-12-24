import { act, renderHook } from '@testing-library/react';
import { AxiosError, type AxiosResponse } from 'axios';
import { isNotFound, useAsyncData, useReloadWhile } from '../useAsyncData';

/** A `load` whose answers the test hands out, in any order. */
function requests<T>() {
  const pending: { resolve: (v: T) => void; reject: (e: unknown) => void }[] =
    [];
  const load = vi.fn(
    () =>
      new Promise<T>((resolve, reject) => pending.push({ resolve, reject })),
  );
  const answer = (n: number, value: T) =>
    act(async () => pending[n].resolve(value));
  const fail = (n: number, error: unknown = new Error('down')) =>
    act(async () => pending[n].reject(error));
  return { load, answer, fail };
}

describe('useAsyncData', () => {
  it('loads on mount', async () => {
    const { load, answer } = requests<string>();
    const { result } = renderHook(() => useAsyncData(load));
    expect(result.current).toMatchObject({ data: undefined, loading: true });

    await answer(0, 'a');
    expect(result.current).toMatchObject({
      data: 'a',
      loading: false,
      error: null,
    });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('reports a failed load, and recovers on reload', async () => {
    const { load, answer, fail } = requests<string>();
    const { result } = renderHook(() => useAsyncData(load));
    const error = new Error('down');
    await fail(0, error);
    expect(result.current).toMatchObject({
      data: undefined,
      loading: false,
      error,
    });

    act(() => void result.current.reload());
    // Still failed until the retry answers, so the page can say so.
    expect(result.current).toMatchObject({ loading: true, error });
    await answer(1, 'a');
    expect(result.current).toMatchObject({
      data: 'a',
      loading: false,
      error: null,
    });
  });

  it('keeps the data while it reloads and when that fails', async () => {
    const { load, answer, fail } = requests<string>();
    const { result } = renderHook(() => useAsyncData(load));
    await answer(0, 'a');

    act(() => void result.current.reload());
    expect(result.current).toMatchObject({ data: 'a', loading: true });
    await fail(1);
    expect(result.current).toMatchObject({ data: 'a', loading: false });
    expect(result.current.error).toBeInstanceOf(Error);
  });

  it('never replaces a newer answer with an older one', async () => {
    const { load, answer } = requests<string>();
    const { result } = renderHook(() => useAsyncData(load));
    act(() => void result.current.reload());

    await answer(1, 'new');
    expect(result.current).toMatchObject({ data: 'new', loading: false });
    await answer(0, 'old');
    expect(result.current.data).toBe('new');
  });

  it('shows answers that arrive in order while a newer request runs', async () => {
    const { load, answer } = requests<string>();
    const { result } = renderHook(() => useAsyncData(load));
    act(() => void result.current.reload());

    await answer(0, 'first');
    expect(result.current).toMatchObject({ data: 'first', loading: true });
    await answer(1, 'second');
    expect(result.current).toMatchObject({ data: 'second', loading: false });
  });

  it('ignores a failure of a request that was overtaken', async () => {
    const { load, answer, fail } = requests<string>();
    const { result } = renderHook(() => useAsyncData(load));
    act(() => void result.current.reload());

    await fail(0);
    expect(result.current).toMatchObject({ loading: true, error: null });
    await answer(1, 'a');
    expect(result.current).toMatchObject({ data: 'a', error: null });
  });

  it('drops an answer from before an update and asks again', async () => {
    const { load, answer } = requests<string[]>();
    const { result } = renderHook(() => useAsyncData(load));
    await answer(0, ['a', 'b']);
    act(() => void result.current.reload());

    // "b" is deleted while the refresh is still running.
    act(() => result.current.update((d) => d.filter((x) => x !== 'b')));
    expect(result.current.data).toEqual(['a']);
    expect(load).toHaveBeenCalledTimes(3);
    await answer(1, ['a', 'b']);
    expect(result.current.data).toEqual(['a']);
    await answer(2, ['a']);
    expect(result.current).toMatchObject({ data: ['a'], loading: false });
  });

  it('updates without a request when none is running', async () => {
    const { load, answer } = requests<string[]>();
    const { result } = renderHook(() => useAsyncData(load));
    await answer(0, ['a']);
    act(() => result.current.update((d) => [...d, 'b']));
    expect(result.current.data).toEqual(['a', 'b']);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('loads when there is nothing to update yet', async () => {
    const { load, answer, fail } = requests<string[]>();
    const { result } = renderHook(() => useAsyncData(load));
    await fail(0);
    act(() => result.current.update((d) => [...d, 'b']));
    await answer(1, ['a', 'b']);
    expect(result.current.data).toEqual(['a', 'b']);
  });

  it('starts over when load changes and drops the earlier answer', async () => {
    const a = requests<string>();
    const b = requests<string>();
    const { result, rerender } = renderHook(({ load }) => useAsyncData(load), {
      initialProps: { load: a.load },
    });
    await a.answer(0, 'a');
    act(() => void result.current.reload());

    rerender({ load: b.load });
    expect(result.current).toMatchObject({ data: undefined, loading: true });
    await a.answer(1, 'a again');
    expect(result.current.data).toBeUndefined();
    await b.answer(0, 'b');
    expect(result.current.data).toBe('b');

    // reload asks the current source
    act(() => void result.current.reload());
    expect(a.load).toHaveBeenCalledTimes(2);
    expect(b.load).toHaveBeenCalledTimes(2);
  });

  it('keeps the previous data for paging when asked to', async () => {
    const a = requests<string>();
    const b = requests<string>();
    const { result, rerender } = renderHook(
      ({ load }) => useAsyncData(load, { keepPrevious: true }),
      { initialProps: { load: a.load } },
    );
    await a.answer(0, 'page 1');
    rerender({ load: b.load });
    expect(result.current).toMatchObject({ data: 'page 1', loading: true });
    await b.answer(0, 'page 2');
    expect(result.current).toMatchObject({ data: 'page 2', loading: false });
  });

  it('runs onLoaded for answers it uses, and not after unmount', async () => {
    const { load, answer } = requests<string>();
    const onLoaded = vi.fn();
    const { result, unmount } = renderHook(() =>
      useAsyncData(load, { onLoaded }),
    );
    act(() => void result.current.reload());
    await answer(1, 'new');
    await answer(0, 'old');
    expect(onLoaded.mock.calls).toEqual([['new']]);

    act(() => void result.current.reload());
    unmount();
    await answer(2, 'late');
    expect(onLoaded).toHaveBeenCalledTimes(1);

    await result.current.reload();
    expect(load).toHaveBeenCalledTimes(3);
  });
});

describe('useReloadWhile', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('waits for each answer, and stops when inactive or unmounted', () => {
    const reload = vi.fn().mockResolvedValue(undefined);
    const { rerender, unmount } = renderHook(
      ({ active, loading }) =>
        useReloadWhile(
          active,
          { data: undefined, error: null, loading, reload },
          100,
        ),
      { initialProps: { active: true, loading: true } },
    );
    vi.advanceTimersByTime(500);
    expect(reload).not.toHaveBeenCalled();

    rerender({ active: true, loading: false });
    vi.advanceTimersByTime(100);
    expect(reload).toHaveBeenCalledTimes(1);

    rerender({ active: true, loading: true });
    rerender({ active: false, loading: false });
    vi.advanceTimersByTime(500);
    expect(reload).toHaveBeenCalledTimes(1);

    rerender({ active: true, loading: false });
    unmount();
    vi.advanceTimersByTime(500);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

it('useReloadWhile goes on when an answer comes before the next render', async () => {
  vi.useFakeTimers();
  const load = vi.fn(() => Promise.reject(new Error('down')));
  renderHook(() => useReloadWhile(true, useAsyncData(load), 100));
  for (let i = 0; i < 4; i++) {
    // act renders once at its end, so "loading" starts and ends unseen.
    await act(() => vi.advanceTimersByTimeAsync(110));
  }
  vi.useRealTimers();
  expect(load.mock.calls.length).toBeGreaterThanOrEqual(4);
});

it('isNotFound tells a missing thing from a failed request', () => {
  const answered = (status: number) =>
    new AxiosError('x', undefined, undefined, undefined, {
      status,
    } as AxiosResponse);
  expect(isNotFound(answered(404))).toBe(true);
  expect(isNotFound(answered(400))).toBe(true);
  expect(isNotFound(answered(500))).toBe(false);
  expect(isNotFound(new AxiosError('Network Error'))).toBe(false);
  expect(isNotFound(null)).toBe(false);
});

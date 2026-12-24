import { act, renderHook } from '@testing-library/react';
import { usePolling } from '../usePolling';

describe('usePolling', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('polls one at a time and stops when told to', async () => {
    let answer: (stop: boolean) => void = () => {};
    const poll = vi.fn(() => new Promise<boolean>((r) => (answer = r)));
    const { result } = renderHook(() => usePolling<number>(poll, 1000));
    result.current.start(1);

    // A slow answer: no second request next to it.
    await act(() => vi.advanceTimersByTimeAsync(3500));
    expect(poll).toHaveBeenCalledTimes(1);

    await act(async () => answer(false));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(poll).toHaveBeenCalledTimes(2);

    await act(async () => answer(true));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('does not start after unmount', async () => {
    const poll = vi.fn().mockResolvedValue(false);
    const { result, unmount } = renderHook(() =>
      usePolling<number>(poll, 1000),
    );
    result.current.start(1);
    unmount();
    result.current.start(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(poll).not.toHaveBeenCalled();
  });
});

import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PageBoundary } from '../../components/PageBoundary';
import { RELOAD_INTERVAL_MS, lazyPage } from '../lazyPage';

const chunkError = () =>
  Promise.reject(
    new TypeError('Failed to fetch dynamically imported module: /assets/x.js'),
  );

describe('lazyPage', () => {
  const reload = vi.fn();

  const open = (load: () => Promise<{ default: () => React.ReactNode }>) => {
    const Page = lazyPage(load);
    render(
      <MemoryRouter>
        <PageBoundary fallback={<p>Loading...</p>}>
          <Page />
        </PageBoundary>
      </MemoryRouter>,
    );
    return act(async () => {});
  };

  beforeEach(() => {
    sessionStorage.clear();
    vi.stubGlobal('location', { reload });
    // React logs the errors the boundary catches
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    reload.mockReset();
  });

  it('renders the page once it has loaded', async () => {
    await open(() => Promise.resolve({ default: () => <p>Billing page</p> }));
    expect(screen.getByText('Billing page')).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads when the chunk is gone, showing the fallback meanwhile', async () => {
    await open(chunkError);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Loading...')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('offers a reload instead of looping when the chunk stays missing', async () => {
    vi.useFakeTimers();
    await open(chunkError);
    expect(reload).toHaveBeenCalledTimes(1);

    // The page after the automatic reload
    vi.advanceTimersByTime(RELOAD_INTERVAL_MS - 1);
    await open(chunkError);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent(
      "Couldn't load this page",
    );
    act(() => screen.getByRole('button', { name: 'Reload' }).click());
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('reloads again for a later deploy', async () => {
    vi.useFakeTimers();
    await open(chunkError);
    vi.advanceTimersByTime(RELOAD_INTERVAL_MS);
    await open(chunkError);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('does not reload while offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    await open(chunkError);
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('does not reload when it cannot remember that it did', async () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
    });
    await open(chunkError);
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });
});

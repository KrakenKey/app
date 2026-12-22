import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { PageBoundary } from '../PageBoundary';

function Broken(): never {
  throw new Error('render failed');
}

describe('PageBoundary', () => {
  it('replaces only the failed page, and clears when another opens', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <MemoryRouter initialEntries={['/broken']}>
        <Link to="/fine">Other page</Link>
        <PageBoundary fallback={null}>
          <Routes>
            <Route path="/broken" element={<Broken />} />
            <Route path="/fine" element={<p>Fine</p>} />
          </Routes>
        </PageBoundary>
      </MemoryRouter>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      "Couldn't load this page",
    );

    await userEvent.click(screen.getByRole('link', { name: 'Other page' }));
    expect(screen.getByText('Fine')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    vi.restoreAllMocks();
  });
});

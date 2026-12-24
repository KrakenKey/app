import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { render } from '../../test/test-utils';
import { server } from '../../test/mocks/server';
import { API_URL } from '../../services/api';
import { readInvitationToken } from '../../services/organizationService';
import Invitation from '../Invitation';

const mockLogin = vi.fn();
let mockAuthenticated = true;

vi.mock('../../hooks/useAuth', async () => {
  const actual = await vi.importActual('../../hooks/useAuth');
  return {
    ...actual,
    useAuth: () => ({
      login: mockLogin,
      loginWithMicrosoft: vi.fn(),
      user: mockAuthenticated
        ? { username: 'sam', email: 'sam@example.com', groups: [] }
        : null,
      isAuthenticated: mockAuthenticated,
      isLoading: false,
    }),
  };
});

const TOKEN = 'AbC_-123';
const PENDING_KEY = 'kk_pending_invitation_token';

const invitation = {
  id: 'inv_1',
  organizationId: 'org_1',
  organizationName: 'Harborline IT',
  role: 'member',
  email: 'sam@example.com',
  username: 'sam',
  invitedBy: { username: 'maya', email: 'maya@example.com' },
  createdAt: '2026-12-01T00:00:00.000Z',
  expiresAt: '2099-12-08T00:00:00.000Z',
};

/** Records every request the page makes: "METHOD /path?query" and body. */
function invitationApi(view: { status: number; json: unknown }) {
  const seen: { request: string; body: unknown }[] = [];
  const record = async (request: Request) => {
    const url = new URL(request.url);
    const text = await request.text();
    seen.push({
      request: `${request.method} ${url.pathname}${url.search}`,
      body: text && text !== 'null' ? JSON.parse(text) : null,
    });
  };
  server.use(
    http.post(
      `${API_URL}/organizations/invitations/view`,
      async ({ request }) => {
        await record(request);
        return HttpResponse.json(view.json as object, { status: view.status });
      },
    ),
    http.post(
      `${API_URL}/organizations/invitations/accept`,
      async ({ request }) => {
        await record(request);
        return new HttpResponse(null, { status: 204 });
      },
    ),
    http.post(
      `${API_URL}/organizations/invitations/inv_1/decline`,
      async ({ request }) => {
        await record(request);
        return new HttpResponse(null, { status: 204 });
      },
    ),
  );
  return seen;
}

describe('readInvitationToken', () => {
  it('reads the token from the fragment', () => {
    expect(readInvitationToken(`#token=${TOKEN}`)).toBe(TOKEN);
  });

  it.each(['', '#', '#token=', '#token=a b', '#token=a/b', '#other=abc'])(
    'finds none in %j',
    (hash) => expect(readInvitationToken(hash)).toBeNull(),
  );
});

describe('Invitation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    mockAuthenticated = true;
    window.history.pushState({}, '', `/invitation#token=${TOKEN}`);
  });

  afterEach(() => window.history.pushState({}, '', '/'));

  it('shows who invited the user and what joining shares, then joins', async () => {
    const seen = invitationApi({ status: 200, json: invitation });
    const user = userEvent.setup();
    render(<Invitation />);

    await screen.findByText('Join Harborline IT?');
    expect(screen.getByText('maya (maya@example.com)')).toBeInTheDocument();
    expect(
      screen.getByText(/your domains and certificates move to its owner/),
    ).toBeInTheDocument();
    // Opening the link accepts nothing
    expect(seen).toEqual([
      {
        request: 'POST /organizations/invitations/view',
        body: { token: TOKEN },
      },
    ]);

    await user.click(screen.getByRole('button', { name: 'Join organization' }));

    await screen.findByText('You joined Harborline IT');
    expect(seen[1]).toEqual({
      request: 'POST /organizations/invitations/accept',
      body: { token: TOKEN },
    });
  });

  it('declines without joining', async () => {
    const seen = invitationApi({ status: 200, json: invitation });
    const user = userEvent.setup();
    render(<Invitation />);

    await user.click(await screen.findByRole('button', { name: 'Decline' }));

    await screen.findByText('Invitation declined');
    expect(seen.map((s) => s.request)).toEqual([
      'POST /organizations/invitations/view',
      'POST /organizations/invitations/inv_1/decline',
    ]);
  });

  it('says when the link does not work, and for which account', async () => {
    invitationApi({
      status: 404,
      json: { statusCode: 404, message: "This invitation link doesn't work" },
    });
    render(<Invitation />);

    await screen.findByText("This invitation link doesn't work");
    expect(
      screen.getByText("You're signed in as sam@example.com."),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Join organization' }),
    ).not.toBeInTheDocument();
  });

  it('keeps the token for after sign-in, and asks the API nothing before', async () => {
    mockAuthenticated = false;
    const seen = invitationApi({ status: 200, json: invitation });
    const user = userEvent.setup();
    render(<Invitation />);

    // At once: an expired session sends the browser to the home page
    await waitFor(() =>
      expect(sessionStorage.getItem(PENDING_KEY)).toBe(TOKEN),
    );
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(mockLogin).toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('forgets a kept token once the invitation is shown', async () => {
    sessionStorage.setItem(PENDING_KEY, TOKEN);
    invitationApi({ status: 200, json: invitation });
    render(<Invitation />);

    await screen.findByText('Join Harborline IT?');
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull();
  });

  it('points to the email when opened without a token', () => {
    window.history.pushState({}, '', '/invitation');
    render(<Invitation />);
    expect(
      screen.getByText(/Open the link in your invitation email/),
    ).toBeInTheDocument();
  });
});

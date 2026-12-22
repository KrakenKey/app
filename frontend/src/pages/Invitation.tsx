import React, { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import axios from 'axios';
import { Building2, Loader2 } from 'lucide-react';
import type { OrgInvitation } from '@krakenkey/shared';
import { useAuth } from '../hooks/useAuth';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';
import { MicrosoftLogo } from '../components/MicrosoftLogo';
import { isMicrosoftSignInEnabled } from '../utils/signInSources';
import {
  acceptInvitation,
  declineInvitation,
  forgetPendingInvitation,
  readInvitationToken,
  rememberPendingInvitation,
  viewInvitation,
} from '../services/organizationService';

type Result = { token: string } & (
  | { kind: 'ready' | 'working' | 'joined'; invitation: OrgInvitation }
  | { kind: 'declined' }
  | { kind: 'error'; message: string }
);

function errorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const msg = err.response?.data?.message;
    if (typeof msg === 'string') return msg;
  }
  return 'Something went wrong. Try again in a minute.';
}

function InvitationDetails({ invitation }: { invitation: OrgInvitation }) {
  const rows: [string, string][] = [
    ['Role', invitation.role],
    [
      'Invited by',
      invitation.invitedBy
        ? `${invitation.invitedBy.username} (${invitation.invitedBy.email})`
        : 'a former member',
    ],
    ['Your account', `${invitation.username} (${invitation.email})`],
    ['Expires', new Date(invitation.expiresAt).toLocaleDateString()],
  ];
  return (
    <dl className="mt-6 space-y-1.5 text-left text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="flex gap-2">
          <dt className="shrink-0 text-zinc-500">{label}:</dt>
          <dd className="break-all text-zinc-300">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

const dashboardLink = (
  <Link
    to="/dashboard/organizations"
    className="mt-6 inline-flex h-9 items-center rounded-lg bg-accent px-3.5 text-sm font-semibold text-bg hover:bg-accent-hover"
  >
    Go to the dashboard
  </Link>
);

/**
 * Where the link in an organization invitation email leads:
 * /invitation#token=... The token stays in the URL fragment, which browsers
 * send to no server, and reaches the API in a request body.
 */
const Invitation: React.FC = () => {
  const { user, isAuthenticated, isLoading, login, loginWithMicrosoft } =
    useAuth();
  const token = readInvitationToken(useLocation().hash);
  const [latest, setLatest] = useState<Result | null>(null);
  // Another link opened in this tab changes the token: start over
  const result = latest?.token === token ? latest : null;

  const needsSignIn = !isLoading && !isAuthenticated && !!token;
  useEffect(() => {
    // Right away, not when signing in starts: with an expired session the
    // API client sends the browser to the home page on its own.
    if (needsSignIn && token) rememberPendingInvitation(token);
  }, [needsSignIn, token]);

  const canView = !isLoading && isAuthenticated && !!token;
  useEffect(() => {
    if (!canView || !token) return;
    let ignore = false;
    forgetPendingInvitation();
    viewInvitation(token)
      .then(
        (invitation) =>
          !ignore && setLatest({ token, kind: 'ready', invitation }),
      )
      .catch(
        (err) =>
          !ignore &&
          setLatest({ token, kind: 'error', message: errorMessage(err) }),
      );
    return () => {
      ignore = true;
    };
  }, [canView, token]);

  const respond = async (accept: boolean) => {
    if (result?.kind !== 'ready' || !token) return;
    const { invitation } = result;
    setLatest({ token, kind: 'working', invitation });
    try {
      if (accept) {
        await acceptInvitation(token);
        setLatest({ token, kind: 'joined', invitation });
      } else {
        await declineInvitation(invitation.id);
        setLatest({ token, kind: 'declined' });
      }
    } catch (err) {
      setLatest({ token, kind: 'error', message: errorMessage(err) });
    }
  };

  let title = 'Organization invitation';
  let body: React.ReactNode;

  if (isLoading) {
    body = <Loader2 className="mx-auto h-6 w-6 animate-spin text-accent" />;
  } else if (!token) {
    body = (
      <p className="text-text-muted">
        Open the link in your invitation email to see and accept it.
      </p>
    );
  } else if (!isAuthenticated) {
    const microsoft = isMicrosoftSignInEnabled();
    body = (
      <>
        <p className="text-text-muted">
          Sign in with the account the invitation was sent to. You see who
          invited you before you decide.
        </p>
        <div className="mt-6 flex flex-col gap-2.5">
          <Button
            variant="primary"
            size="lg"
            onClick={login}
            className="w-full"
          >
            Sign in
          </Button>
          {microsoft && (
            <Button
              variant="secondary"
              size="lg"
              onClick={loginWithMicrosoft}
              icon={<MicrosoftLogo className="h-[18px] w-[18px]" />}
              className="w-full"
            >
              Continue with Microsoft
            </Button>
          )}
        </div>
      </>
    );
  } else if (!result) {
    body = <Loader2 className="mx-auto h-6 w-6 animate-spin text-accent" />;
  } else {
    switch (result.kind) {
      case 'ready':
      case 'working': {
        const { invitation } = result;
        const busy = result.kind === 'working';
        title = `Join ${invitation.organizationName}?`;
        body = (
          <>
            <InvitationDetails invitation={invitation} />
            <p className="mt-6 text-left text-sm text-text-muted">
              If you join, the members of{' '}
              <strong className="text-text">
                {invitation.organizationName}
              </strong>{' '}
              can see your domains, certificates and endpoints and request
              certificates for your verified domains. If the organization is
              deleted, your domains and certificates move to its owner. Only
              join organizations you know and trust.
            </p>
            <div className="mt-6 flex justify-center gap-3">
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => respond(false)}
              >
                Decline
              </Button>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => respond(true)}
              >
                {busy ? 'Working...' : 'Join organization'}
              </Button>
            </div>
          </>
        );
        break;
      }
      case 'joined':
        title = `You joined ${result.invitation.organizationName}`;
        body = (
          // A full page load, so the session picks up the organization
          <a
            href="/dashboard/organizations"
            className="inline-flex h-9 items-center rounded-lg bg-accent px-3.5 text-sm font-semibold text-bg hover:bg-accent-hover"
          >
            Go to the organization
          </a>
        );
        break;
      case 'declined':
        title = 'Invitation declined';
        body = (
          <>
            <p className="text-text-muted">Nothing changed in your account.</p>
            {dashboardLink}
          </>
        );
        break;
      case 'error':
        body = (
          <>
            <p className="text-red-400">{result.message}</p>
            {user && (
              <p className="mt-4 text-sm text-text-muted">
                You&apos;re signed in as {user.email}.
              </p>
            )}
            {dashboardLink}
          </>
        );
        break;
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-bg px-4 py-10">
      <Card className="w-full max-w-md p-8 text-center">
        <Building2 className="mx-auto h-8 w-8 text-accent" />
        <h1 className="mb-4 mt-4 text-xl font-semibold text-text">{title}</h1>
        {body}
      </Card>
    </div>
  );
};

export default Invitation;

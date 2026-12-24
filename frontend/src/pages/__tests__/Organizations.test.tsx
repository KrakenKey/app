import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type { Organization } from '../../services/organizationService';
import Organizations from '../Organizations';
import { toast } from '../../utils/toast';
import { ConfirmProvider } from '../../context/ConfirmContext';

const { orgService, authUser } = vi.hoisted(() => ({
  orgService: {
    fetchOrganization: vi.fn(),
    inviteMember: vi.fn(),
    removeMember: vi.fn(),
    updateMemberRole: vi.fn(),
    createOrganization: vi.fn(),
    updateOrganization: vi.fn(),
    transferOwnership: vi.fn(),
    deleteOrganization: vi.fn(),
    fetchMyInvitations: vi.fn(),
    declineInvitation: vi.fn(),
    fetchOrgInvitations: vi.fn(),
    revokeInvitation: vi.fn(),
    fetchChangeImpact: vi.fn(),
  },
  authUser: {
    id: 'usr_owner',
    plan: 'business',
    organizationId: 'org_1' as string | null,
    role: 'owner' as string,
  },
}));

vi.mock('../../services/organizationService', () => orgService);
vi.mock('../../hooks/useAuth', () => ({
  useAuth: () => ({ user: authUser, refreshUser: vi.fn() }),
}));
vi.mock('../../utils/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const org: Organization = {
  id: 'org_1',
  name: 'Harborline IT',
  ownerId: 'usr_owner',
  plan: 'business',
  createdAt: '2026-01-01T00:00:00.000Z',
  members: [
    {
      id: 'usr_owner',
      username: 'maya',
      email: 'maya@example.com',
      displayName: 'Maya Okafor',
      role: 'owner',
    },
    {
      id: 'usr_devon',
      username: 'devon',
      email: 'devon@example.com',
      displayName: 'Devon Price',
      role: 'admin',
    },
    {
      id: 'usr_alex',
      username: 'alex.chen',
      email: 'alex@example.com',
      displayName: null,
      role: 'viewer',
    },
  ],
};

const invitation = {
  id: 'inv_1',
  organizationId: 'org_1',
  organizationName: 'Harborline IT',
  role: 'member' as const,
  email: 'sam@example.com',
  username: 'sam',
  invitedBy: { username: 'maya', email: 'maya@example.com' },
  createdAt: '2026-12-01T00:00:00.000Z',
  expiresAt: '2026-12-08T00:00:00.000Z',
};

function renderPage() {
  return render(
    <MemoryRouter>
      <ConfirmProvider>
        <Organizations />
      </ConfirmProvider>
    </MemoryRouter>,
  );
}

describe('Organizations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authUser.role = 'owner';
    authUser.id = 'usr_owner';
    authUser.plan = 'business';
    orgService.fetchOrganization.mockResolvedValue(org);
    orgService.removeMember.mockResolvedValue(undefined);
    orgService.updateMemberRole.mockResolvedValue(undefined);
    orgService.inviteMember.mockResolvedValue({ status: 'invited' });
    orgService.fetchOrgInvitations.mockResolvedValue([]);
    orgService.fetchMyInvitations.mockResolvedValue([]);
    orgService.fetchChangeImpact.mockResolvedValue({
      change: 'member_leaves',
      domains: ['a.example', 'b.example'],
      certificates: 1,
      connectorCertificates: [],
    });
    authUser.organizationId = 'org_1';
    authUser.plan = 'business';
  });

  it('shows members with a name and email, and a neutral role for the owner', async () => {
    renderPage();
    await screen.findByText('Maya Okafor');

    expect(screen.getByText('3 members')).toBeInTheDocument();
    // A member without a display name falls back to the username
    const alexRow = screen.getByRole('row', { name: /alex\.chen/ });
    expect(within(alexRow).getByText('alex@example.com')).toBeInTheDocument();
    // The owner's role is a badge, not a picker
    const ownerRow = screen.getByRole('row', { name: /Maya Okafor/ });
    expect(within(ownerRow).getByText('Owner')).toBeInTheDocument();
    expect(within(ownerRow).queryByRole('combobox')).not.toBeInTheDocument();
    expect(
      within(ownerRow).queryByRole('button', { name: /more actions/i }),
    ).not.toBeInTheDocument();
  });

  it('shows the member count without a limit on an unlimited plan', async () => {
    renderPage();
    expect(await screen.findByText('3 members')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Invite member' })).toBeEnabled();
  });

  it('shows the members against the plan limit, and stops at it', async () => {
    authUser.plan = 'pro';
    renderPage();
    expect(await screen.findByText('3 of 3 members')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Invite member' }),
    ).toBeDisabled();
    expect(screen.getByText(/Your plan includes 3 members/)).toHaveTextContent(
      'Remove one to invite another. Business has no limit. See plans',
    );
  });

  it('allows invites below the plan limit', async () => {
    authUser.plan = 'pro';
    orgService.fetchOrganization.mockResolvedValue({
      ...org,
      members: org.members.slice(0, 2),
    });
    renderPage();
    expect(await screen.findByText('2 of 3 members')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Invite member' })).toBeEnabled();
    expect(screen.queryByText(/Your plan includes/)).toBeNull();
  });

  it('offers a retry when the organization fails to load', async () => {
    orgService.fetchOrganization.mockRejectedValueOnce(new Error('down'));
    renderPage();
    expect(
      await screen.findByText("Couldn't load your organization"),
    ).toBeInTheDocument();
    expect(screen.queryByText('No members yet')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Maya Okafor')).toBeInTheDocument();
  });

  it('puts Invite member in the page header', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Maya Okafor');

    await user.click(screen.getByRole('button', { name: 'Invite member' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.type(dialog.getByLabelText('Email address'), 'sam@example.com');
    await user.selectOptions(dialog.getByLabelText('Role'), 'viewer');
    expect(dialog.getByText('Read-only access')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Invite' }));

    expect(orgService.inviteMember).toHaveBeenCalledWith(
      'org_1',
      'sam@example.com',
      'viewer',
    );
    // The user is invited, not added: the toast says they have to accept
    expect(toast.success).toHaveBeenCalledWith(
      'Invitation sent to sam@example.com. They join once they accept it from the link in the email.',
    );
  });

  it('keeps the dialog open when the invitation email could not be sent', async () => {
    const user = userEvent.setup();
    const message = "The invitation email couldn't be sent";
    orgService.inviteMember.mockRejectedValue({
      response: { status: 503, data: { message } },
    });
    renderPage();
    await screen.findByText('Maya Okafor');
    await user.click(screen.getByRole('button', { name: 'Invite member' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.type(dialog.getByRole('textbox'), 'sam@example.com');
    await user.click(dialog.getByRole('button', { name: 'Invite' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message));
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('lists pending invitations for an owner and withdraws one', async () => {
    const user = userEvent.setup();
    orgService.fetchOrgInvitations.mockResolvedValue([invitation]);
    orgService.revokeInvitation.mockResolvedValue(undefined);
    renderPage();

    await screen.findByText('Pending invitations');
    expect(screen.getByText('sam@example.com')).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', {
        name: 'Withdraw invitation to sam@example.com',
      }),
    );

    expect(orgService.revokeInvitation).toHaveBeenCalledWith('org_1', 'inv_1');
    await waitFor(() =>
      expect(screen.queryByText('Pending invitations')).not.toBeInTheDocument(),
    );
  });

  it('does not load pending invitations for a viewer', async () => {
    authUser.role = 'viewer';
    authUser.id = 'usr_alex';
    renderPage();
    await screen.findByText('Maya Okafor');
    expect(orgService.fetchOrgInvitations).not.toHaveBeenCalled();
  });

  describe('a user in no organization', () => {
    beforeEach(() => {
      authUser.organizationId = null;
      authUser.role = null as unknown as string;
      authUser.plan = 'free';
      authUser.id = 'usr_sam';
      orgService.fetchMyInvitations.mockResolvedValue([
        { id: 'inv_1', expiresAt: '2026-12-08T00:00:00.000Z' },
      ]);
    });

    it('is sent to the email, and is not told who the invitation is from', async () => {
      renderPage();

      await screen.findByText('Check your email for an invitation');
      expect(
        screen.queryByRole('button', { name: /accept|join/i }),
      ).not.toBeInTheDocument();
    });

    it('declines an invitation', async () => {
      const user = userEvent.setup();
      orgService.declineInvitation.mockResolvedValue(undefined);
      renderPage();

      await user.click(
        await screen.findByRole('button', { name: /^Decline the invitation/ }),
      );

      expect(orgService.declineInvitation).toHaveBeenCalledWith('inv_1');
      await waitFor(() =>
        expect(
          screen.queryByText('Check your email for an invitation'),
        ).not.toBeInTheDocument(),
      );
    });
  });

  it('changes a role with the role picker', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Devon Price');

    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Role for Devon Price' }),
      'member',
    );
    expect(orgService.updateMemberRole).toHaveBeenCalledWith(
      'org_1',
      'usr_devon',
      'member',
    );
  });

  it('asks before making someone a viewer, naming what stops renewing', async () => {
    orgService.fetchChangeImpact.mockResolvedValue({
      change: 'member_becomes_viewer',
      domains: [],
      certificates: 0,
      connectorCertificates: [
        { certificateId: 1, name: 'www.a.example', connectorName: 'web-01' },
      ],
    });
    const user = userEvent.setup();
    renderPage();
    await user.selectOptions(
      await screen.findByRole('combobox', { name: 'Role for Devon Price' }),
      'viewer',
    );

    const dialog = await screen.findByRole('dialog', {
      name: 'Make this member a viewer?',
    });
    expect(dialog).toHaveTextContent(
      'No longer renewed by a connector: www.a.example (web-01)',
    );
    expect(orgService.updateMemberRole).not.toHaveBeenCalled();
    await user.click(
      within(dialog).getByRole('button', { name: 'Make viewer' }),
    );
    await waitFor(() =>
      expect(orgService.updateMemberRole).toHaveBeenCalledWith(
        'org_1',
        'usr_devon',
        'viewer',
      ),
    );
  });

  it('removes a member from the row menu', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Devon Price');

    expect(
      screen.queryByRole('button', { name: /^remove/i }),
    ).not.toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: 'More actions for Devon Price' }),
    );
    await user.click(
      screen.getByRole('menuitem', { name: 'Remove from organization' }),
    );

    const dialog = await screen.findByRole('dialog', {
      name: 'Remove member?',
    });
    expect(orgService.fetchChangeImpact).toHaveBeenCalledWith(
      'org_1',
      'member_leaves',
      'usr_devon',
    );
    expect(dialog).toHaveTextContent(
      'Leaving with Devon Price: 2 domains (a.example, b.example) and 1 certificate.',
    );
    expect(dialog).toHaveTextContent(
      "add it to another member's account and verify it there first",
    );
    await user.click(
      within(dialog).getByRole('button', { name: 'Remove member' }),
    );
    await waitFor(() =>
      expect(orgService.removeMember).toHaveBeenCalledWith(
        'org_1',
        'usr_devon',
      ),
    );
  });

  it('tells a member who leaves that their domains need verifying again', async () => {
    authUser.role = 'viewer';
    authUser.id = 'usr_alex';
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole('button', { name: 'More actions for alex.chen' }),
    );
    await user.click(
      screen.getByRole('menuitem', { name: 'Leave organization' }),
    );

    const dialog = await screen.findByRole('dialog', {
      name: 'Leave organization?',
    });
    expect(dialog).toHaveTextContent('You lose access to Harborline IT.');
    expect(dialog).toHaveTextContent('You have to verify the domains again');
  });

  it('still asks when the affected domains could not be loaded', async () => {
    orgService.fetchChangeImpact.mockRejectedValue(new Error('offline'));
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole('button', {
        name: 'More actions for Devon Price',
      }),
    );
    await user.click(
      screen.getByRole('menuitem', { name: 'Remove from organization' }),
    );

    expect(
      await screen.findByRole('dialog', { name: 'Remove member?' }),
    ).toHaveTextContent('Their domains and certificates leave');
  });

  it('shows what moves to the owner before the organization is deleted', async () => {
    orgService.fetchChangeImpact.mockResolvedValue({
      change: 'organization_deleted',
      domains: ['a.example'],
      certificates: 3,
      connectorCertificates: [
        { certificateId: 1, name: 'www.a.example', connectorName: 'web-01' },
      ],
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Delete' }));

    expect(
      await screen.findByText(/1 domain \(a\.example\) and 3 certificates/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /No longer renewed by a connector: www\.a\.example \(web-01\)/,
      ),
    ).toBeInTheDocument();
  });

  it('hides management controls from a viewer, except leaving', async () => {
    authUser.role = 'viewer';
    authUser.id = 'usr_alex';
    renderPage();
    await screen.findByText('Maya Okafor');

    expect(
      screen.queryByRole('button', { name: 'Invite member' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'More actions for alex.chen' }),
    ).toBeInTheDocument();
  });
});

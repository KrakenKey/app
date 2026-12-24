import api from './api';
import { API_ROUTES } from '@krakenkey/shared';
import type {
  InviteMemberResponse,
  OrgChange,
  OrgChangeImpact,
  OrgInvitation,
  OrgRole,
  PendingInvitation,
} from '@krakenkey/shared';

export type { OrgInvitation, PendingInvitation };

/** Holds the emailed token while the user signs in (see Callback). */
export const PENDING_INVITATION_TOKEN_KEY = 'kk_pending_invitation_token';

/** The token in the fragment of an emailed link (`#token=...`). */
export function readInvitationToken(hash: string): string | null {
  return /^#token=([A-Za-z0-9_-]+)$/.exec(hash)?.[1] ?? null;
}

export function rememberPendingInvitation(token: string): void {
  try {
    sessionStorage.setItem(PENDING_INVITATION_TOKEN_KEY, token);
  } catch {
    // Without storage the user opens the emailed link again after signing in.
  }
}

export function forgetPendingInvitation(): void {
  try {
    sessionStorage.removeItem(PENDING_INVITATION_TOKEN_KEY);
  } catch {
    // Nothing was stored.
  }
}

export interface OrgMember {
  id: string;
  username: string;
  email: string;
  displayName?: string | null;
  role: OrgRole;
}

export interface Organization {
  id: string;
  name: string;
  ownerId: string;
  plan: string;
  createdAt: string;
  members: OrgMember[];
}

export async function createOrganization(name: string): Promise<Organization> {
  const response = await api.post<Organization>(API_ROUTES.ORGANIZATIONS.BASE, {
    name,
  });
  return response.data;
}

export async function fetchOrganization(id: string): Promise<Organization> {
  const response = await api.get<Organization>(
    API_ROUTES.ORGANIZATIONS.BY_ID(id),
  );
  return response.data;
}

export async function inviteMember(
  orgId: string,
  email: string,
  role: Exclude<OrgRole, 'owner'>,
): Promise<InviteMemberResponse> {
  const response = await api.post<InviteMemberResponse>(
    API_ROUTES.ORGANIZATIONS.MEMBERS(orgId),
    { email, role },
  );
  return response.data;
}

/** The signed-in user's pending invitations: id and expiry only. */
export async function fetchMyInvitations(): Promise<PendingInvitation[]> {
  const response = await api.get<PendingInvitation[]>(
    API_ROUTES.ORGANIZATIONS.MY_INVITATIONS,
  );
  return response.data;
}

/** The invitation an emailed link is for. */
export async function viewInvitation(token: string): Promise<OrgInvitation> {
  const response = await api.post<OrgInvitation>(
    API_ROUTES.ORGANIZATIONS.VIEW_INVITATION,
    { token },
  );
  return response.data;
}

/** Joins the organization, with the token from the emailed link. */
export async function acceptInvitation(token: string): Promise<void> {
  await api.post(API_ROUTES.ORGANIZATIONS.ACCEPT_INVITATION, { token });
}

export async function declineInvitation(invitationId: string): Promise<void> {
  await api.post(API_ROUTES.ORGANIZATIONS.DECLINE_INVITATION(invitationId));
}

/** Pending invitations of an organization (owners and admins). */
export async function fetchOrgInvitations(
  orgId: string,
): Promise<OrgInvitation[]> {
  const response = await api.get<OrgInvitation[]>(
    API_ROUTES.ORGANIZATIONS.INVITATIONS(orgId),
  );
  return response.data;
}

export async function revokeInvitation(
  orgId: string,
  invitationId: string,
): Promise<void> {
  await api.delete(API_ROUTES.ORGANIZATIONS.INVITATION(orgId, invitationId));
}

export async function removeMember(
  orgId: string,
  userId: string,
): Promise<void> {
  await api.delete(API_ROUTES.ORGANIZATIONS.MEMBER(orgId, userId));
}

/** What a member leaving, or deleting the organization, would change. */
export async function fetchChangeImpact(
  orgId: string,
  change: OrgChange,
  userId?: string,
): Promise<OrgChangeImpact> {
  const response = await api.get<OrgChangeImpact>(
    API_ROUTES.ORGANIZATIONS.CHANGE_IMPACT(orgId),
    { params: { change, userId } },
  );
  return response.data;
}

export async function updateOrganization(
  orgId: string,
  name: string,
): Promise<Organization> {
  const response = await api.patch<Organization>(
    API_ROUTES.ORGANIZATIONS.BY_ID(orgId),
    { name },
  );
  return response.data;
}

export async function deleteOrganization(orgId: string): Promise<void> {
  await api.delete(API_ROUTES.ORGANIZATIONS.BY_ID(orgId));
}

export async function transferOwnership(
  orgId: string,
  email: string,
): Promise<void> {
  await api.post(API_ROUTES.ORGANIZATIONS.TRANSFER_OWNERSHIP(orgId), {
    email,
  });
}

export async function updateMemberRole(
  orgId: string,
  userId: string,
  role: Exclude<OrgRole, 'owner'>,
): Promise<void> {
  await api.patch(API_ROUTES.ORGANIZATIONS.MEMBER(orgId, userId), { role });
}

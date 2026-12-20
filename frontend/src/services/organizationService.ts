import api from './api';
import { API_ROUTES } from '@krakenkey/shared';
import type {
  InviteMemberResponse,
  OrgInvitation,
  OrgRole,
} from '@krakenkey/shared';

export type { OrgInvitation };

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

/** The signed-in user's pending invitations. */
export async function fetchMyInvitations(): Promise<OrgInvitation[]> {
  const response = await api.get<OrgInvitation[]>(
    API_ROUTES.ORGANIZATIONS.MY_INVITATIONS,
  );
  return response.data;
}

export async function acceptInvitation(invitationId: string): Promise<void> {
  await api.post(API_ROUTES.ORGANIZATIONS.ACCEPT_INVITATION(invitationId));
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

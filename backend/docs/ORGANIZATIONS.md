# Organizations

Organizations allow teams to share domains, certificates, and endpoints under a single account with role-based access control.

## Requirements

- Organizations require the **Pro** plan or higher. Pro allows 3 members (owner included); Business and Enterprise have no member limit. Inviting a new member past the limit returns `402` with `code: "plan_limit_exceeded"`; existing members are never removed
- A user can only belong to one organization at a time
- Users with an active paid personal subscription cannot join an organization (cancel first or let it lapse)

## Roles

| Role | Manage Members | Manage Settings | Billing | View Resources | Create Resources |
|------|---------------|----------------|---------|---------------|-----------------|
| **Owner** | Yes | Yes | Yes | Yes | Yes |
| **Admin** | Yes | Yes | No | Yes | Yes |
| **Member** | No | No | No | Yes | Yes |
| **Viewer** | No | No | No | Yes | No |

- Each organization has exactly one owner
- Only owners can transfer ownership, delete the organization, or manage billing
- Admins can invite/remove members and update settings but cannot change the owner or access billing
- Members can create and manage resources (domains, certs, endpoints, portfolio reports, alert channels, connectors) but cannot manage the organization itself
- Viewers have read-only access: they get `403` on every route that creates or changes those resources. They can still edit their own profile, manage their own API keys and GitHub trust policies, revoke their own connectors, delete share links of their own reports, and leave the organization
- Owners and admins can revoke any certificate of the organization. Members can revoke only their own

## API Endpoints

### Create Organization

```
POST /organizations
```

**Request:**
```json
{
  "name": "My Team"
}
```

The creating user becomes the owner. Their personal subscription is converted to an organization subscription.

Name must be 2–80 characters.

### Get Organization

```
GET /organizations/:id
```

Returns the organization with its member list:

```json
{
  "id": "uuid",
  "name": "My Team",
  "ownerId": "user-id",
  "status": "active",
  "createdAt": "2026-03-27T10:00:00.000Z",
  "members": [
    {
      "id": "user-id",
      "username": "alice",
      "email": "alice@example.com",
      "displayName": "Alice",
      "role": "owner"
    }
  ]
}
```

### Invite Member

```
POST /organizations/:id/members
```

**Request:**
```json
{
  "email": "bob@example.com",
  "role": "member"
}
```

Inviting does not add the user. It creates a pending invitation, valid for 7 days, and emails the user a link. They join only when they open the link, sign in and accept. Joining lets the organization's members see the user's domains, certificates and endpoints and request certificates for their verified domains, so it always needs the user's consent.

- The invited user must already have an account (have logged in at least once). The email address is matched without regard to letter case; when more than one account matches, the invitation is refused (`409`)
- The user must not belong to another organization
- The user must not have an active paid subscription. The answer (`409`) is the same as for a user in another organization, so it doesn't say which of the two applies
- The organization must have a free member seat (checked again on accept)
- Default role is `member` if not specified
- Available roles for invitation: `admin`, `member`, `viewer`
- Inviting the same user again replaces the pending invitation (new role, expiry and link); the previous link stops working
- Inviting someone who is already a member only changes their role
- Email must be set up (`KK_SMTP_HOST`). When the invitation email can't be sent, the invitation is removed and the response is `503`

**Response:** `{ "status": "invited", "invitation": { ... } }`, or `{ "status": "role_updated" }` for an existing member.

### Invitations

```
GET    /organizations/invitations                              # your pending invitations (id and expiry)
POST   /organizations/invitations/view                         # show the one a link is for (dashboard session only)
POST   /organizations/invitations/accept                       # join (dashboard session only)
POST   /organizations/invitations/:invitationId/decline        # decline (dashboard session only)
GET    /organizations/:id/invitations                          # owners and admins
DELETE /organizations/:id/invitations/:invitationId            # withdraw (owners and admins, dashboard session only)
```

The email links to `/invitation#token=...` in the dashboard. The token is 32 random bytes, works once and only for the invited user, and the database holds only its SHA-256 hash. It sits after the `#`, which browsers send to no server, and the page posts it in the request body to `view` and `accept`. If the user has to sign in first, the page brings them back afterwards.

Without the link, the invited user sees only that an invitation is waiting and when it expires, with a reminder to check their email. They can decline it from there.

An invitation can only be seen, accepted or declined by the user it was sent to (others get `404`). Accepting checks again that the invitation hasn't expired, the organization isn't being dissolved, the user is in no organization and has no active paid plan of their own (`409`), and that the organization has a free seat (`402`). On success (`204`) the user joins with the invited role, and their other pending invitations are dropped.

Invitation object (for owners and admins, and from `view`):

```json
{
  "id": "uuid",
  "organizationId": "uuid",
  "organizationName": "Acme",
  "role": "member",
  "email": "bob@example.com",
  "username": "bob",
  "invitedBy": { "username": "alice", "email": "alice@example.com" },
  "createdAt": "2026-12-16T10:00:00.000Z",
  "expiresAt": "2026-12-23T10:00:00.000Z"
}
```

### Remove Member

```
DELETE /organizations/:id/members/:userId
```

- Owners and admins can remove any non-owner member
- Members and viewers can remove themselves (leave the organization), and nobody else (`403`)
- The owner cannot be removed — use ownership transfer instead
- The member's domains and certificates stay with the member. Their domains become unverified and get a new verification code, so they have to prove control again; the member gets the domain verification email and the `domain.verification_failed` alert for each domain that was verified. Certificates stay valid, but they can't be renewed until the domain is verified again
- If the organization still needs a domain, add it to another member's account and verify it there before the member leaves
- Assignments between the member's endpoints and other members' connected probes, and the other way round, are removed

### Preview a Change

```
GET /organizations/:id/change-impact?change=member_leaves&userId=:userId
GET /organizations/:id/change-impact?change=member_becomes_viewer&userId=:userId
GET /organizations/:id/change-impact?change=organization_deleted
```

What the change would do to domains and certificates, shown in the dashboard before it is confirmed (dashboard session only). Members can ask about leaving themselves, owners and admins about anyone, and only the owner about deleting the organization.

```json
{
  "change": "member_leaves",
  "domains": ["example.com"],
  "certificates": 2,
  "connectorCertificates": [
    { "certificateId": 12, "name": "www.example.com", "connectorName": "web-01" }
  ]
}
```

`domains` and `certificates` (failed and revoked ones not counted) are the ones that go with the member, or, for `organization_deleted`, the ones of other members that move to the owner. `connectorCertificates` are certificates with `managedBy: "connector"` that a connector stops renewing.

### Connectors and Organization Changes

A connector acts for the member who created it. It stops renewing a certificate when that member and the certificate's owner are no longer in the same organization, when the member becomes a viewer, and when the organization is deleted (certificates move to the owner, connectors stay with their members). The owner of each such certificate gets one email that names the certificates and connectors; it follows the `connector_stale` email preference.

### Update Organization

```
PATCH /organizations/:id
```

**Request:**
```json
{
  "name": "New Team Name"
}
```

Requires owner or admin role.

### Delete Organization

```
DELETE /organizations/:id
```

Owner only. Queues an asynchronous dissolution process:
1. Non-owner member resources (domains, certificates) are transferred to the owner, and domains keep their verification. A hostname that several members added becomes one domain. Endpoints and probes stay with their owners; assignments between different members are removed. Members' API keys are not: they stay with the member, who keeps holding them
2. Member associations are cleared
3. The organization subscription reverts to a personal subscription
4. The organization record is deleted

### Transfer Ownership

```
POST /organizations/:id/transfer-ownership
```

**Request:**
```json
{
  "email": "bob@example.com"
}
```

Owner only. The specified user must be a current member. The current owner becomes an admin after transfer.

### Update Member Role

```
PATCH /organizations/:id/members/:userId
```

**Request:**
```json
{
  "role": "admin"
}
```

Requires owner or admin role. Available roles: `admin`, `member`, `viewer`. The `owner` role can only be assigned via the transfer ownership endpoint.

## Organization Entity Schema

| Column | Type | Description |
|--------|------|-------------|
| `id` | UUID | Primary key |
| `name` | varchar | Organization name (2–80 chars) |
| `ownerId` | varchar | Owner user ID (indexed) |
| `status` | enum | `active` or `dissolving` |
| `createdAt` | timestamp | Creation time |

## Resource Sharing

When a user belongs to an organization, all organization members can access each other's resources:
- **Domains**: Shared across the team — any member's verified domain can authorize certificates for other members
- **Certificates**: Visible to all members; write access depends on role
- **Endpoints**: Shared monitoring across the team
- **API Keys**: Individual per user (not shared)

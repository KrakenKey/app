import {
  Controller,
  Post,
  Patch,
  Delete,
  Get,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  HttpCode,
  HttpStatus,
  ParseUUIDPipe,
} from '@nestjs/common';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiParam,
} from '@nestjs/swagger';
import { OrganizationsService } from './organizations.service';
import { CreateOrgDto } from './dto/create-org.dto';
import { InviteMemberDto } from './dto/invite-member.dto';
import { InvitationTokenDto } from './dto/invitation-token.dto';
import { UpdateOrgDto } from './dto/update-org.dto';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto';
import { ChangeImpactQueryDto } from './dto/change-impact-query.dto';
import { TransferOwnershipDto } from './dto/transfer-ownership.dto';
import { JwtOrApiKeyGuard } from '../auth/guards/jwt-or-api-key.guard';
import { RoleGuard } from '../auth/guards/role.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import type { RequestWithUser } from '../auth/interfaces/request-with-user.interface';
import { RateLimitCategoryDecorator } from '../throttler/decorators/rate-limit-category.decorator';
import { RateLimitCategory } from '../throttler/interfaces/rate-limit-category.enum';
import { SessionOnly } from '../auth/decorators/session-only.decorator';
import { RequireScope } from '../auth/decorators/require-scope.decorator';

@Controller('organizations')
@ApiTags('Organizations')
@ApiBearerAuth()
@UseGuards(JwtOrApiKeyGuard, RoleGuard)
export class OrganizationsController {
  constructor(private readonly orgsService: OrganizationsService) {}

  /**
   * Create a new organization. The caller becomes the owner.
   * Any authenticated user without an existing org may call this.
   */
  @Post()
  @SessionOnly()
  @ApiOperation({ summary: 'Create a new organization' })
  @ApiResponse({ status: 201, description: 'Organization created' })
  @ApiResponse({ status: 409, description: 'User already belongs to an org' })
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_WRITE)
  create(@Request() req: RequestWithUser, @Body() dto: CreateOrgDto) {
    return this.orgsService.create(req.user.userId, dto.name);
  }

  /**
   * The signed-in user's pending invitations: only that they exist. Who
   * sent one, and for which organization, is in the email. Declared before
   * ':id' so that 'invitations' is not read as an organization id.
   */
  @Get('invitations')
  @RequireScope('account:read')
  @ApiOperation({
    summary:
      'List your pending organization invitations (id and expiry; the details are in the invitation email)',
  })
  @ApiResponse({ status: 200, description: 'Pending invitations' })
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_READ)
  myInvitations(@Request() req: RequestWithUser) {
    return this.orgsService.listInvitationsForUser(req.user.userId);
  }

  /**
   * The invitation an emailed link is for. The token travels in the body,
   * so it doesn't end up in request logs.
   */
  @Post('invitations/view')
  @SessionOnly()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Show the invitation an emailed link is for' })
  @ApiResponse({ status: 200, description: 'The invitation' })
  @ApiResponse({ status: 404, description: 'Invitation not found or expired' })
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_WRITE)
  viewInvitation(
    @Body() dto: InvitationTokenDto,
    @Request() req: RequestWithUser,
  ) {
    return this.orgsService.viewInvitation(req.user.userId, dto.token);
  }

  /**
   * Accept an invitation and join the organization, with the token from
   * the invitation email. Only the invited user, from a dashboard session:
   * joining shares the user's domains with the organization, so an API key
   * cannot do it.
   */
  @Post('invitations/accept')
  @SessionOnly()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Accept an organization invitation from its emailed link',
  })
  @ApiResponse({ status: 204, description: 'Joined the organization' })
  @ApiResponse({ status: 404, description: 'Invitation not found or expired' })
  @ApiResponse({
    status: 409,
    description:
      'Already in an organization, active paid plan, or organization dissolving',
  })
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_WRITE)
  async acceptInvitation(
    @Body() dto: InvitationTokenDto,
    @Request() req: RequestWithUser,
  ): Promise<void> {
    await this.orgsService.acceptInvitation(req.user.userId, dto.token);
  }

  /** Decline an invitation. Only the invited user. */
  @Post('invitations/:invitationId/decline')
  @SessionOnly()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Decline an organization invitation' })
  @ApiParam({ name: 'invitationId', description: 'Invitation UUID' })
  @ApiResponse({ status: 204, description: 'Invitation declined' })
  @ApiResponse({ status: 404, description: 'Invitation not found' })
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_WRITE)
  async declineInvitation(
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
    @Request() req: RequestWithUser,
  ): Promise<void> {
    await this.orgsService.declineInvitation(req.user.userId, invitationId);
  }

  /**
   * Get organization details including member list.
   * Only members of the org may call this.
   */
  @Get(':id')
  @RequireScope('account:read')
  @ApiOperation({ summary: 'Get organization details' })
  @ApiParam({ name: 'id', description: 'Organization UUID' })
  @ApiResponse({ status: 200, description: 'Organization details' })
  @ApiResponse({ status: 404, description: 'Organization not found' })
  @Roles('owner', 'admin', 'member', 'viewer')
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_READ)
  findOne(@Param('id') id: string, @Request() req: RequestWithUser) {
    return this.orgsService.findForMember(id, req.user.userId);
  }

  /**
   * What a member leaving, or deleting the organization, would do to its
   * domains and certificates. The dashboard shows it before confirming.
   */
  @Get(':id/change-impact')
  @SessionOnly()
  @ApiOperation({
    summary: 'Show what a member leaving or deleting the organization changes',
  })
  @ApiParam({ name: 'id', description: 'Organization UUID' })
  @ApiResponse({
    status: 200,
    description: 'Affected domains and certificates',
  })
  @ApiResponse({
    status: 403,
    description:
      'Asking about someone else needs the owner or admin role; about deleting the organization, the owner role',
  })
  @ApiResponse({ status: 404, description: 'Organization not found' })
  @Roles('owner', 'admin', 'member', 'viewer')
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_READ)
  changeImpact(
    @Param('id') orgId: string,
    @Query() query: ChangeImpactQueryDto,
    @Request() req: RequestWithUser,
  ) {
    return this.orgsService.changeImpact(
      orgId,
      req.user.userId,
      query.change,
      query.userId,
    );
  }

  /**
   * Invite a user to the organization.
   * Caller must be an owner or admin of the target org.
   */
  @Post(':id/members')
  @SessionOnly()
  @ApiOperation({
    summary:
      'Invite a user to the organization (they join once they accept), or change a member role',
  })
  @ApiParam({ name: 'id', description: 'Organization UUID' })
  @ApiResponse({
    status: 201,
    description:
      "Invitation created ({ status: 'invited' }) or existing member's role changed ({ status: 'role_updated' })",
  })
  @ApiResponse({ status: 404, description: 'Organization or user not found' })
  @ApiResponse({
    status: 409,
    description:
      'User already in another org, or several accounts match the email address',
  })
  @ApiResponse({
    status: 503,
    description: 'The invitation email could not be sent; nobody was invited',
  })
  @Roles('owner', 'admin')
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_WRITE)
  inviteMember(
    @Param('id') orgId: string,
    @Request() req: RequestWithUser,
    @Body() dto: InviteMemberDto,
  ) {
    return this.orgsService.inviteMember(
      orgId,
      req.user.userId,
      dto.email,
      dto.role,
    );
  }

  /** Pending invitations of the organization. Owners and admins only. */
  @Get(':id/invitations')
  @RequireScope('account:read')
  @ApiOperation({ summary: "List the organization's pending invitations" })
  @ApiParam({ name: 'id', description: 'Organization UUID' })
  @ApiResponse({ status: 200, description: 'Pending invitations' })
  @Roles('owner', 'admin')
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_READ)
  orgInvitations(@Param('id') orgId: string, @Request() req: RequestWithUser) {
    return this.orgsService.listOrgInvitations(orgId, req.user.userId);
  }

  /** Withdraw a pending invitation. Owners and admins only. */
  @Delete(':id/invitations/:invitationId')
  @SessionOnly()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Withdraw a pending invitation' })
  @ApiParam({ name: 'id', description: 'Organization UUID' })
  @ApiParam({ name: 'invitationId', description: 'Invitation UUID' })
  @ApiResponse({ status: 204, description: 'Invitation withdrawn' })
  @ApiResponse({ status: 404, description: 'Invitation not found' })
  @Roles('owner', 'admin')
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_WRITE)
  async revokeInvitation(
    @Param('id') orgId: string,
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
    @Request() req: RequestWithUser,
  ): Promise<void> {
    await this.orgsService.revokeInvitation(
      orgId,
      req.user.userId,
      invitationId,
    );
  }

  /**
   * Remove a member from the organization.
   * Caller must be an owner or admin, or the member removing themselves.
   * Every role is let in so that anyone can leave; the service refuses a
   * member or viewer removing someone else, and the owner leaving.
   */
  @Delete(':id/members/:userId')
  @SessionOnly()
  @ApiOperation({ summary: 'Remove a member from the organization' })
  @ApiParam({ name: 'id', description: 'Organization UUID' })
  @ApiParam({ name: 'userId', description: 'User ID to remove' })
  @ApiResponse({ status: 204, description: 'Member removed' })
  @ApiResponse({ status: 400, description: 'Cannot remove the owner' })
  @ApiResponse({
    status: 403,
    description: 'Only owners and admins can remove someone else',
  })
  @ApiResponse({ status: 404, description: 'Member not found in org' })
  @Roles('owner', 'admin', 'member', 'viewer')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_WRITE)
  removeMember(
    @Param('id') orgId: string,
    @Param('userId') targetUserId: string,
    @Request() req: RequestWithUser,
  ) {
    return this.orgsService.removeMember(orgId, req.user.userId, targetUserId);
  }

  /**
   * Update organization fields (e.g. name).
   * Caller must be owner or admin.
   */
  @Patch(':id')
  @SessionOnly()
  @ApiOperation({ summary: 'Update organization' })
  @ApiParam({ name: 'id', description: 'Organization UUID' })
  @ApiResponse({ status: 200, description: 'Organization updated' })
  @Roles('owner', 'admin')
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_WRITE)
  update(
    @Param('id') orgId: string,
    @Request() req: RequestWithUser,
    @Body() dto: UpdateOrgDto,
  ) {
    return this.orgsService.update(orgId, req.user.userId, dto.name!);
  }

  /**
   * Delete the organization. Only the owner may do this.
   */
  @Delete(':id')
  @SessionOnly()
  @ApiOperation({ summary: 'Delete organization' })
  @ApiParam({ name: 'id', description: 'Organization UUID' })
  @ApiResponse({ status: 204, description: 'Organization deleted' })
  @Roles('owner')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_WRITE)
  deleteOrg(@Param('id') orgId: string, @Request() req: RequestWithUser) {
    return this.orgsService.delete(orgId, req.user.userId);
  }

  /**
   * Transfer ownership to another member.
   * Only the current owner may call this.
   */
  @Post(':id/transfer-ownership')
  @SessionOnly()
  @ApiOperation({ summary: 'Transfer organization ownership' })
  @ApiParam({ name: 'id', description: 'Organization UUID' })
  @ApiResponse({ status: 201, description: 'Ownership transferred' })
  @Roles('owner')
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_WRITE)
  transferOwnership(
    @Param('id') orgId: string,
    @Request() req: RequestWithUser,
    @Body() dto: TransferOwnershipDto,
  ) {
    return this.orgsService.transferOwnership(
      orgId,
      req.user.userId,
      dto.email,
    );
  }

  /**
   * Update a member's role. Cannot assign 'owner' — use transfer-ownership instead.
   * Caller must be owner or admin.
   */
  @Patch(':id/members/:userId')
  @SessionOnly()
  @ApiOperation({ summary: "Update a member's role" })
  @ApiParam({ name: 'id', description: 'Organization UUID' })
  @ApiParam({ name: 'userId', description: 'User ID' })
  @ApiResponse({ status: 200, description: 'Role updated' })
  @Roles('owner', 'admin')
  @RateLimitCategoryDecorator(RateLimitCategory.AUTHENTICATED_WRITE)
  updateMemberRole(
    @Param('id') orgId: string,
    @Param('userId') targetUserId: string,
    @Request() req: RequestWithUser,
    @Body() dto: UpdateMemberRoleDto,
  ) {
    return this.orgsService.updateMemberRole(
      orgId,
      req.user.userId,
      targetUserId,
      dto.role,
    );
  }
}

import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-custom';
import { Request } from 'express';
import { AuthService } from '../auth.service';
import { bearerToken, isUserApiKey } from '../bearer-token';
import {
  ApiKeySecurityService,
  apiKeyLockoutError,
} from '../services/api-key-security.service';
import type { ApiKeyContext } from '../api-key-restrictions';

@Injectable()
export class ApiKeyStrategy extends PassportStrategy(Strategy, 'api-key') {
  constructor(
    private readonly authService: AuthService,
    private readonly apiKeySecurity: ApiKeySecurityService,
  ) {
    super();
  }

  async validate(req: Request) {
    const apiKey = bearerToken(req.headers.authorization);
    if (!isUserApiKey(apiKey)) {
      // Not an API key token — return null so Passport tries other strategies
      return null;
    }

    // Brute-force lockout check runs before any hashing work. If the rate
    // limiter already counted this request's key as failed, that may have
    // started the lockout: this request still gets its 401.
    const ip = req.ip ?? '';
    if (
      !this.apiKeySecurity.failureCounted(req) &&
      (await this.apiKeySecurity.isLockedOut(ip))
    ) {
      throw apiKeyLockoutError();
    }

    const record = await this.authService.validateApiKey(apiKey, {
      ip,
      hash: this.apiKeySecurity.keyHash(req),
    });
    if (!record) {
      await this.apiKeySecurity.recordFailure(ip, req);
      throw new UnauthorizedException('Invalid API key');
    }

    const keyContext: ApiKeyContext = {
      id: record.id,
      scopes: record.scopes ?? null,
      allowedDomainIds: record.allowedDomainIds ?? null,
      allowedCertIds: record.allowedCertIds ?? null,
      connectorId: record.connectorId ?? null,
    };
    return {
      userId: record.user.id,
      apiKeyId: record.id,
      groups: record.user.groups,
      apiKey: keyContext,
    };
  }
}

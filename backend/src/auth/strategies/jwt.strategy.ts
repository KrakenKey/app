import { Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-jwt';
import type { Request } from 'express';
import { ConfigService } from '@nestjs/config';
import { bearerToken } from '../bearer-token';
import {
  SessionKeysService,
  signingKeyId,
} from '../services/session-keys.service';
import type { JwtPayload } from '../interfaces/jwt-payload.interface';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private configService: ConfigService,
    @Optional()
    keys: SessionKeysService = new SessionKeysService(configService),
  ) {
    super({
      jwtFromRequest: (req: Request) => bearerToken(req.headers.authorization),
      secretOrKeyProvider: (
        _req: Request,
        token: string,
        done: (err: Error | null, key?: string) => void,
      ) => {
        const kid = signingKeyId(token);
        if (!kid) return done(null);
        keys.get(kid).then(
          (key) => done(null, key ?? undefined),
          // The guard turns it into a 503, see signInOutage
          (err: Error) => done(err),
        );
      },
      algorithms: ['RS256'],
      ignoreExpiration: false,
    });
  }

  validate(payload: JwtPayload) {
    const expectedIssuer = this.configService.get<string>(
      'KK_AUTHENTIK_ISSUER_URL',
    );
    if (payload.iss !== expectedIssuer) {
      throw new UnauthorizedException(
        `Issuer mismatch: expected ${expectedIssuer}, got ${payload.iss}`,
      );
    }

    return {
      userId: payload.sub,
      username: payload.preferred_username,
      email: payload.email,
      groups: payload.groups || [],
    };
  }
}

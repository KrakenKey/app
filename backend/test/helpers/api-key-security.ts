import { ApiKeySecurityService } from '../../src/auth/services/api-key-security.service';

/** A stand-in for ApiKeySecurityService: nobody is locked out. */
export function mockApiKeySecurity() {
  return {
    provide: ApiKeySecurityService,
    useValue: {
      isLockedOut: jest.fn().mockResolvedValue(false),
      recordFailure: jest.fn().mockResolvedValue(undefined),
      failureCounted: jest.fn().mockReturnValue(false),
      keyHash: jest.fn().mockReturnValue(undefined),
    },
  };
}

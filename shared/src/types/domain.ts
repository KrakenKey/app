export interface Domain {
  id: string;
  hostname: string;
  verificationCode: string;
  isVerified: boolean;
  /** When the domain last passed verification; null if never. */
  verifiedAt?: string | null;
  userId: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDomainRequest {
  hostname: string;
}

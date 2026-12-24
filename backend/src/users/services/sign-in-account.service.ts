import { InjectQueue } from '@nestjs/bullmq';
import { assertQueueAvailable } from '../../common/redis/fail-fast-queue';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, UnrecoverableError } from 'bullmq';

export const SIGN_IN_DELETION_QUEUE = 'signInDeletion';

export interface SignInDeletionJob {
  /** The Authentik `sub`, which is also our user id. */
  userId: string;
  /** Only used to look the account up; `userId` decides. */
  email: string;
}

/** The parts of an Authentik user this service reads. */
interface AuthentikUser {
  pk: number;
  uid: string;
  type: string;
  is_superuser: boolean;
}

const REQUEST_TIMEOUT_MS = 10_000;
const PAGE_SIZE = 100;

/**
 * Deletes the Authentik account (email address, password, authenticators) of
 * someone who deleted their KrakenKey account.
 *
 * It signs in to Authentik as its own client, with the API's client secret.
 * The Authentik blueprints let that client see and delete ordinary customers
 * only; the checks here are a second line.
 *
 * Off unless KK_AUTHENTIK_ACCOUNT_DELETION_CLIENT_ID is set.
 */
@Injectable()
export class SignInAccountService {
  private readonly logger = new Logger(SignInAccountService.name);

  constructor(
    private readonly config: ConfigService,
    @InjectQueue(SIGN_IN_DELETION_QUEUE)
    private readonly queue: Queue<SignInDeletionJob>,
  ) {}

  /** Throws while a deletion can't be queued, before anything is deleted. */
  async assertCanQueueDeletion(): Promise<void> {
    if (this.clientId) await assertQueueAvailable(this.queue);
  }

  /**
   * Queues the deletion. Throws when it can't be queued, so call it while the
   * KrakenKey account still exists and the user can try again. The job does
   * nothing if the account is still there when it runs.
   */
  async queueDeletion(userId: string, email: string): Promise<void> {
    if (!this.clientId) {
      this.logger.warn(
        `Sign-in account kept: KK_AUTHENTIK_ACCOUNT_DELETION_CLIENT_ID is not set (user=${userId})`,
      );
      return;
    }
    await this.queue.add(
      'delete',
      { userId, email },
      {
        // Leaves the browser time to sign out of Authentik first.
        delay: 15_000,
        // Retries for about four hours.
        attempts: 10,
        backoff: { type: 'exponential', delay: 30_000 },
        // The job holds an email address: don't keep it around.
        removeOnComplete: true,
        removeOnFail: { age: 7 * 24 * 60 * 60 },
      },
    );
  }

  /** Throws UnrecoverableError when trying again would not help. */
  async delete({ userId, email }: SignInDeletionJob): Promise<void> {
    const token = await this.getToken();
    const user = await this.find(token, userId, email);
    if (!user) {
      throw new UnrecoverableError(
        'Authentik has no account with this id that the API may delete',
      );
    }
    if (user.type !== 'external' || user.is_superuser) {
      throw new UnrecoverableError(
        'The Authentik account does not belong to an ordinary customer',
      );
    }
    const res = await this.request(`/api/v3/core/users/${user.pk}/`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Authentik refused the deletion (${res.status})`);
    }
  }

  private get clientId(): string | undefined {
    return this.config
      .get<string>('KK_AUTHENTIK_ACCOUNT_DELETION_CLIENT_ID')
      ?.trim();
  }

  private async getToken(): Promise<string> {
    const res = await this.request('/application/o/token/', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.clientId ?? '',
        client_secret:
          this.config.get<string>('KK_AUTHENTIK_CLIENT_SECRET') ?? '',
        scope: 'goauthentik.io/api',
      }),
    });
    if (!res.ok) {
      throw new Error(`Authentik did not issue a token (${res.status})`);
    }
    return ((await res.json()) as { access_token: string }).access_token;
  }

  /**
   * Authentik can't filter by `uid`, so this looks among the users with the
   * same email address, then among all users it may see, in case the address
   * changed after the last sign-in.
   */
  private async find(
    token: string,
    userId: string,
    email: string,
  ): Promise<AuthentikUser | null> {
    const filters: Record<string, string>[] = [{ email }, {}];
    for (const filter of filters) {
      for (let page = 1; page;) {
        const query = new URLSearchParams({
          ...filter,
          page: String(page),
          page_size: String(PAGE_SIZE),
          include_groups: 'false',
          include_roles: 'false',
        });
        const res = await this.request(`/api/v3/core/users/?${query}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) {
          throw new Error(`Authentik did not list its users (${res.status})`);
        }
        const body = (await res.json()) as {
          pagination: { next: number };
          results: AuthentikUser[];
        };
        const match = body.results.find((user) => user.uid === userId);
        if (match) return match;
        page = body.pagination.next; // 0 on the last page
      }
    }
    return null;
  }

  private request(path: string, init: RequestInit): Promise<Response> {
    const domain = this.config.get<string>('KK_AUTHENTIK_DOMAIN');
    return fetch(`https://${domain}${path}`, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }
}

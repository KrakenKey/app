import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from 'crypto';
import { FindOperator } from 'typeorm';
import {
  rotateMessage,
  rotateMessageFor,
  tokenMessage,
  tokenMessageFor,
} from '../../src/connectors/connector-crypto';

/**
 * In-memory stand-ins for the connector tables, the short-lived key store
 * and the nonce store, so e2e tests can run the real ConnectorsService and
 * real auth guards end to end without Postgres or Redis.
 */

type Row = Record<string, any>;

function matches(row: Row, criteria: Row): boolean {
  return Object.entries(criteria).every(([k, v]) => {
    if (v instanceof FindOperator) {
      if (v.type === 'isNull') return row[k] === null || row[k] === undefined;
      if (v.type === 'in') return (v.value as unknown[]).includes(row[k]);
      throw new Error(`fake repo: unsupported operator ${v.type}`);
    }
    // uuids compare case-insensitively in Postgres
    if (k === 'id' && typeof v === 'string' && typeof row[k] === 'string') {
      return row[k].toLowerCase() === v.toLowerCase();
    }
    return row[k] === v;
  });
}

export class FakeConnectorRepo {
  rows: Row[] = [];

  create(v: Row): Row {
    return { ...v };
  }

  async save(v: Row): Promise<Row> {
    v.id ??= randomUUID();
    v.createdAt ??= new Date();
    this.rows.push(v);
    return v;
  }

  async find({ where }: { where: Row }): Promise<Row[]> {
    return this.rows
      .filter((r) => matches(r, where))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((r) => ({ ...r }));
  }

  async findOne({ where }: { where: Row }): Promise<Row | null> {
    const r = this.rows.find((x) => matches(x, where));
    return r ? { ...r } : null;
  }

  async count({ where }: { where: Row }): Promise<number> {
    return this.rows.filter((r) => matches(r, where)).length;
  }

  async update(criteria: Row | string, changes: Row) {
    const where = typeof criteria === 'string' ? { id: criteria } : criteria;
    const hit = this.rows.filter((r) => matches(r, where));
    for (const r of hit) Object.assign(r, changes);
    return { affected: hit.length };
  }

  /**
   * The enrollment UPDATE ... RETURNING. Runs synchronously inside
   * execute(), like the single SQL statement it stands for, so two
   * concurrent enrollments can't both match.
   */
  createQueryBuilder() {
    let values: Row = {};
    let params: Row = {};
    const conditions: string[] = [];
    const qb = {
      update: () => qb,
      set: (v: Row) => ((values = v), qb),
      where: (c: string, p: Row) => (
        conditions.push(c),
        (params = { ...params, ...p }),
        qb
      ),
      andWhere: (c: string, p: Row = {}) => (
        conditions.push(c),
        (params = { ...params, ...p }),
        qb
      ),
      returning: () => qb,
      execute: async () => {
        const expected = [
          '"enrollmentTokenHash" = :hash',
          '"enrollmentTokenExpiresAt" > :now',
          '"enrolledAt" IS NULL',
          '"revokedAt" IS NULL',
        ];
        if (conditions.join('|') !== expected.join('|')) {
          throw new Error(
            `fake repo: unexpected update ${conditions.join(' AND ')}`,
          );
        }
        const row = this.rows.find(
          (r) =>
            r.enrollmentTokenHash === params.hash &&
            r.enrollmentTokenExpiresAt > params.now &&
            !r.enrolledAt &&
            !r.revokedAt,
        );
        if (!row) return { raw: [] };
        Object.assign(row, values);
        return { raw: [{ id: row.id, name: row.name, userId: row.userId }] };
      },
    };
    return qb;
  }
}

/** connector_deployment, keyed by (connectorId, certificateId, label). */
export class FakeDeploymentRepo {
  rows: Row[] = [];

  async find({ where }: { where: Row }): Promise<Row[]> {
    return this.rows
      .filter((r) => matches(r, where))
      .sort(
        (a, b) =>
          a.connectorId.localeCompare(b.connectorId) ||
          a.certificateId - b.certificateId ||
          a.label.localeCompare(b.label),
      )
      .map((r) => ({ ...r }));
  }

  async delete(criteria: Row | Row[]) {
    const list = Array.isArray(criteria) ? criteria : [criteria];
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !list.some((c) => matches(r, c)));
    return { affected: before - this.rows.length };
  }

  async upsert(rows: Row[], keys: string[]) {
    for (const row of rows) {
      const i = this.rows.findIndex((r) => keys.every((k) => r[k] === row[k]));
      if (i >= 0) this.rows[i] = { ...row };
      else this.rows.push({ ...row });
    }
  }
}

/** Any repository that only needs find() over fixed rows. */
export function fixedRepo(rows: Row[]) {
  return {
    find: async ({ where }: { where: Row }) =>
      rows.filter((r) => matches(r, where)).map((r) => ({ ...r })),
    findOne: async ({ where }: { where: Row }) =>
      rows.find((r) => matches(r, where)) ?? null,
  };
}

export interface FakeKey {
  id: string;
  user: { id: string; groups: string[] };
  source: string | null;
  connectorId: string | null;
  scopes: string[] | null;
  allowedCertIds: number[] | null;
  allowedDomainIds: string[] | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

/** The parts of AuthService connectors and ApiKeyStrategy use. */
export class FakeAuthService {
  keys = new Map<string, FakeKey>();

  constructor(
    private readonly owned: { certIds: number[]; domainIds: string[] },
  ) {}

  hmacSecret(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }

  async validateRestrictions(
    _userId: string,
    r: { allowedCertIds?: number[]; allowedDomainIds?: string[] },
  ) {
    const certs = r.allowedCertIds?.length
      ? [...new Set(r.allowedCertIds)]
      : null;
    const domains = r.allowedDomainIds?.length
      ? [...new Set(r.allowedDomainIds)]
      : null;
    const badCerts = (certs ?? []).filter(
      (id) => !this.owned.certIds.includes(id),
    );
    if (badCerts.length) {
      throw new BadRequestException(
        `Unknown certificate id(s): ${badCerts.join(', ')}`,
      );
    }
    const badDomains = (domains ?? []).filter(
      (id) => !this.owned.domainIds.includes(id),
    );
    if (badDomains.length) {
      throw new BadRequestException(
        `Unknown domain id(s): ${badDomains.join(', ')}`,
      );
    }
    return {
      scopes: null,
      allowedCertIds: certs,
      allowedDomainIds: domains,
      allowedIps: null,
    };
  }

  async createEphemeralApiKey(
    userId: string,
    _name: string,
    source: string,
    ttlSeconds: number,
    restrictions: {
      scopes: string[] | null;
      allowedDomainIds: string[] | null;
      allowedCertIds: number[] | null;
    },
    options: { connectorId?: string } = {},
  ) {
    const apiKey = `kk_${randomBytes(24).toString('hex')}`;
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
    const id = randomUUID();
    this.keys.set(apiKey, {
      id,
      user: { id: userId, groups: [] },
      source,
      connectorId: options.connectorId ?? null,
      ...restrictions,
      expiresAt,
      revokedAt: null,
    });
    return { id, apiKey, expiresAt };
  }

  /** A dashboard-made key, for tests that need one. */
  addKey(raw: string, userId: string, fields: Partial<FakeKey> = {}) {
    this.keys.set(raw, {
      id: randomUUID(),
      user: { id: userId, groups: [] },
      source: null,
      connectorId: null,
      scopes: null,
      allowedCertIds: null,
      allowedDomainIds: null,
      expiresAt: null,
      revokedAt: null,
      ...fields,
    });
  }

  async revokeConnectorKeys(connectorId: string): Promise<number> {
    let n = 0;
    for (const k of this.keys.values()) {
      if (k.connectorId === connectorId && !k.revokedAt) {
        k.revokedAt = new Date();
        n++;
      }
    }
    return n;
  }

  /** Mirrors AuthService: dead short-lived keys throw instead of returning null. */
  async validateApiKey(raw: string) {
    const k = this.keys.get(raw);
    if (!k) return null;
    const expired = Boolean(k.expiresAt && k.expiresAt < new Date());
    if (k.source && (k.revokedAt || expired)) {
      throw new UnauthorizedException('Invalid API key');
    }
    if (k.revokedAt || expired) return null;
    return k;
  }
}

/** ConnectorAlertGate in memory: cooldowns never expire during a test. */
export class FakeAlertGate {
  private readonly targets = new Set<string>();
  private readonly emailed = new Set<string>();
  private readonly held = new Map<string, number>();

  async claimTargetAlert(c: string, certificateId: number, label: string) {
    const key = `${c}\n${certificateId}\n${label}`;
    if (this.targets.has(key)) return false;
    this.targets.add(key);
    return true;
  }

  async claimEmail(c: string, failures: number): Promise<number | null> {
    if (this.emailed.has(c)) {
      this.held.set(c, (this.held.get(c) ?? 0) + failures);
      return null;
    }
    this.emailed.add(c);
    const held = this.held.get(c) ?? 0;
    this.held.delete(c);
    return held;
  }
}

export class FakeNonceStore {
  private readonly seen = new Set<string>();

  async claim(connectorId: string, nonce: string): Promise<boolean> {
    const key = `${connectorId.toLowerCase()}:${nonce}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }
}

export interface ConnectorKey {
  algorithm: 'ed25519' | 'ecdsa-p384';
  publicB64: string;
  signB64: (msg: string) => string;
}

/** An Ed25519 key pair as a connector would hold it. */
export function connectorKey(): ConnectorKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x!;
  const publicB64 = Buffer.from(x, 'base64url').toString('base64');
  const signB64 = (msg: string) =>
    sign(null, Buffer.from(msg, 'utf8'), privateKey).toString('base64');
  return { algorithm: 'ed25519', publicB64, signB64 };
}

/** An ECDSA P-384 key pair as a connector would hold it. */
export function p384ConnectorKey(): ConnectorKey {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-384',
  });
  const publicB64 = publicKey
    .export({ format: 'der', type: 'spki' })
    .toString('base64');
  const signB64 = (msg: string) =>
    sign('sha384', Buffer.from(msg, 'utf8'), {
      key: privateKey,
      dsaEncoding: 'der',
    }).toString('base64');
  return { algorithm: 'ecdsa-p384', publicB64, signB64 };
}

export function rfc3339(offsetSeconds = 0): string {
  return new Date(Date.now() + offsetSeconds * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');
}

export function newNonce(): string {
  return randomBytes(16).toString('base64url');
}

export function tokenRequest(
  key: ConnectorKey,
  connectorId: string,
  over: { timestamp?: string; nonce?: string; signedId?: string } = {},
) {
  const timestamp = over.timestamp ?? rfc3339();
  const nonce = over.nonce ?? newNonce();
  return {
    connectorId,
    timestamp,
    nonce,
    signature: key.signB64(
      tokenMessage(over.signedId ?? connectorId, timestamp, nonce),
    ),
  };
}

export function rotateRequest(
  signer: ConnectorKey,
  connectorId: string,
  newPublicKey: string,
) {
  const timestamp = rfc3339();
  const nonce = newNonce();
  return {
    connectorId,
    newPublicKey,
    timestamp,
    nonce,
    signature: signer.signB64(
      rotateMessage(connectorId, newPublicKey, timestamp, nonce),
    ),
  };
}

/** A token request signed over the message for the key's algorithm. */
export function tokenRequestFor(
  key: ConnectorKey,
  connectorId: string,
  over: { timestamp?: string; nonce?: string } = {},
) {
  const timestamp = over.timestamp ?? rfc3339();
  const nonce = over.nonce ?? newNonce();
  return {
    connectorId,
    timestamp,
    nonce,
    signature: key.signB64(
      tokenMessageFor(key.algorithm, connectorId, timestamp, nonce),
    ),
  };
}

/** A V2 rotation from `current` to `next`, signed by both. */
export function rotateRequestV2(
  current: ConnectorKey,
  next: ConnectorKey,
  connectorId: string,
) {
  const timestamp = rfc3339();
  const nonce = newNonce();
  const msg = rotateMessageFor(
    current.algorithm,
    next.algorithm,
    connectorId,
    next.publicB64,
    timestamp,
    nonce,
  );
  return {
    connectorId,
    newKeyAlgorithm: next.algorithm,
    newPublicKey: next.publicB64,
    timestamp,
    nonce,
    signature: current.signB64(msg),
    newKeySignature: next.signB64(msg),
  };
}

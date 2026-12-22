/**
 * Funnel events: a closed list of account milestones and actions, recorded
 * by FunnelService into `funnel_events` and counted in Prometheus.
 *
 * Each event has a fixed allowlist of props. Props describe the action,
 * never the account or its resources: no hostnames, domains, emails or IP
 * addresses. Unknown keys are dropped, and so are values of the wrong type.
 */
type PropType = 'boolean' | 'number' | 'string';

export const FUNNEL_EVENT_PROPS = {
  'account.signed_up': {},
  'account.deleted': {},
  'domain.added': { first: 'boolean' },
  'domain.verified': { first: 'boolean' },
  'domain.verify_failed': { reason: 'string' },
  'cert.issued': { first: 'boolean' },
  'cert.renewed': { first: 'boolean' },
  'cert.failed': { renewal: 'boolean', permanent: 'boolean' },
  'report.created': { hosts: 'number' },
  'endpoint.created': { hosted: 'boolean' },
  'api_key.created': {},
  'subscription.started': { plan: 'string', source: 'string' },
} as const satisfies Record<string, Record<string, PropType>>;

export type FunnelEvent = keyof typeof FUNNEL_EVENT_PROPS;

export const FUNNEL_EVENTS = Object.keys(FUNNEL_EVENT_PROPS) as FunnelEvent[];

export type FunnelProps = Record<string, boolean | number | string>;

/** Longest string prop value kept; longer values are cut. */
export const MAX_PROP_STRING_LENGTH = 64;

/**
 * Keeps only the props allowlisted for the event, with the right type.
 * Strings are cut to MAX_PROP_STRING_LENGTH.
 */
export function sanitizeFunnelProps(
  event: FunnelEvent,
  props: Record<string, unknown> | undefined,
): FunnelProps {
  const allowed: Record<string, PropType> = FUNNEL_EVENT_PROPS[event];
  const out: FunnelProps = {};
  if (!props) return out;
  for (const [key, type] of Object.entries(allowed)) {
    const value = props[key];
    if (type === 'boolean' && typeof value === 'boolean') out[key] = value;
    else if (type === 'number' && typeof value === 'number' && isFinite(value))
      out[key] = value;
    else if (type === 'string' && typeof value === 'string')
      out[key] = value.slice(0, MAX_PROP_STRING_LENGTH);
  }
  return out;
}

/**
 * The funnel stages, in order, and the `user` column that records when an
 * account first reached each one. `signed_up` is the account's createdAt.
 */
export const FUNNEL_STAGES = [
  { stage: 'signed_up', column: 'createdAt' },
  { stage: 'domain_added', column: 'firstDomainAddedAt' },
  { stage: 'domain_verified', column: 'firstDomainVerifiedAt' },
  { stage: 'cert_issued', column: 'firstCertIssuedAt' },
  { stage: 'cert_renewed', column: 'firstCertRenewedAt' },
  { stage: 'paid', column: 'firstPaidAt' },
] as const;

/** `user` columns that FunnelService.markFirst may set. */
export type FirstMilestoneColumn =
  | 'firstDomainAddedAt'
  | 'firstDomainVerifiedAt'
  | 'firstCertIssuedAt'
  | 'firstCertRenewedAt'
  | 'firstPaidAt';

/**
 * Events that send an ops notification when KK_OPS_NOTIFY_EVENTS is unset.
 * `:first` limits an event to the account's first one (props.first).
 */
export const DEFAULT_OPS_NOTIFY_EVENTS =
  'account.signed_up,domain.verified:first,cert.issued:first,cert.renewed:first,subscription.started,account.deleted';

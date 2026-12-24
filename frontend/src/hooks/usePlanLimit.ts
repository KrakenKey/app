import { useAuth } from './useAuth';
import {
  formatLimit,
  planLimits,
  upgradeHint,
  type CountedLimitKey,
} from '../utils/planUsage';

type LimitKey =
  'connectors' | 'alertChannels' | 'githubOidcTrusts' | 'orgMembers';

export interface PlanLimitState {
  /** Infinity on unlimited plans. */
  limit: number;
  /** "5" or "Unlimited". */
  limitText: string;
  used: number;
  atLimit: boolean;
  /** Which plan raises the limit, or null. */
  hint: string | null;
}

/**
 * The plan limit for a resource the account creates. Outside an
 * organization the list on the page is the count; inside one the API counts
 * across every member, so the profile's pooled count is used when it has one.
 * The member list itself is always complete, and newer than the profile.
 */
export function usePlanLimit(key: LimitKey, listCount: number): PlanLimitState {
  const { user } = useAuth();
  const plan = (user as { plan?: string } | null)?.plan;
  const limit = planLimits(plan)[key];
  const pooled = (
    user as { resourceCounts?: Partial<Record<CountedLimitKey, number>> } | null
  )?.resourceCounts?.[key];
  const used =
    key !== 'orgMembers' && user?.organizationId && typeof pooled === 'number'
      ? Math.max(pooled, listCount)
      : listCount;
  return {
    limit,
    limitText: formatLimit(limit),
    used,
    atLimit: used >= limit,
    hint: upgradeHint(plan, key),
  };
}

import type { SubscriptionPlan } from './subscription';

export interface ApiErrorResponse {
  statusCode: number;
  message: string | string[];
  error: string;
  timestamp: string;
  path: string;
  /**
   * `plan_limit_exceeded` when a plan limit refused the request;
   * `connector_key_algorithm_not_allowed` when a connector's key algorithm
   * is no longer accepted.
   */
  code?: string;
  /** For plan limit errors: the limit, current usage and plan. */
  limit?: number;
  current?: number;
  plan?: SubscriptionPlan;
  /** For plan limit errors: the next plan up, or null on the largest. */
  upgradeTo?: SubscriptionPlan | null;
  /**
   * For `connector_key_algorithm_not_allowed`: the key algorithms accepted,
   * preferred first.
   */
  keyAlgorithms?: string[];
}

export interface PlanLimitExceededResponse {
  message: string;
  code: 'plan_limit_exceeded';
  limit: number;
  current: number;
  plan: SubscriptionPlan;
  upgradeTo?: SubscriptionPlan | null;
}

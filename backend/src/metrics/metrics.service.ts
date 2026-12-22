import { Injectable, OnModuleInit } from '@nestjs/common';
import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Histogram,
  Registry,
} from 'prom-client';

@Injectable()
export class MetricsService implements OnModuleInit {
  readonly registry = new Registry();

  // --- HTTP ---
  readonly httpRequestsTotal = new Counter({
    name: 'http_requests_total',
    help: 'Total number of HTTP requests',
    labelNames: ['method', 'route', 'status_code'] as const,
    registers: [this.registry],
  });

  readonly httpRequestDuration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'Duration of HTTP requests in seconds',
    labelNames: ['method', 'route'] as const,
    buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
    registers: [this.registry],
  });

  // --- Certificates ---
  readonly certIssuanceTotal = new Counter({
    name: 'cert_issuance_total',
    help: 'Total number of certificate issuance attempts',
    labelNames: ['status'] as const,
    registers: [this.registry],
  });

  readonly ariChecksTotal = new Counter({
    name: 'ari_checks_total',
    help: 'ACME Renewal Information checks by result (ok, none, error, early_replacement)',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });

  readonly acmeChallengeDuration = new Histogram({
    name: 'acme_challenge_duration_seconds',
    help: 'Duration of ACME DNS-01 challenge flow',
    buckets: [5, 15, 30, 60, 120, 300],
    registers: [this.registry],
  });

  readonly activeCertificatesTotal = new Gauge({
    name: 'active_certificates_total',
    help: 'Number of currently issued certificates',
    registers: [this.registry],
  });

  readonly certExpiryDays = new Gauge({
    name: 'cert_expiry_nearest_days',
    help: 'Days until the nearest certificate expires',
    registers: [this.registry],
  });

  // --- Domains ---
  readonly domainsVerifiedTotal = new Counter({
    name: 'domains_verified_total',
    help: 'Total domain verification attempts',
    labelNames: ['status'] as const,
    registers: [this.registry],
  });

  // --- Auth ---
  readonly authTotal = new Counter({
    name: 'auth_total',
    help: 'Total authentication attempts',
    labelNames: ['method', 'status'] as const,
    registers: [this.registry],
  });

  // --- Probes & Endpoints ---
  readonly probeReportsTotal = new Counter({
    name: 'probe_reports_total',
    help: 'Total scan reports submitted by probes',
    labelNames: ['probe_id', 'mode'] as const,
    registers: [this.registry],
  });

  readonly monitoredEndpointsTotal = new Gauge({
    name: 'monitored_endpoints_total',
    help: 'Number of active monitored endpoints',
    labelNames: ['mode'] as const,
    registers: [this.registry],
  });

  readonly endpointCertExpiryDays = new Gauge({
    name: 'endpoint_cert_expiry_days',
    help: 'Days until endpoint certificate expires',
    labelNames: ['host', 'port', 'mode', 'region'] as const,
    registers: [this.registry],
  });

  readonly hostedProbeRegionsActive = new Gauge({
    name: 'hosted_probe_regions_active',
    help: 'Number of active hosted probe regions',
    registers: [this.registry],
  });

  readonly endpointLatencyByRegion = new Histogram({
    name: 'endpoint_latency_by_region_ms',
    help: 'Endpoint scan latency by region in milliseconds',
    labelNames: ['host', 'port', 'region'] as const,
    buckets: [10, 25, 50, 100, 250, 500, 1000, 2500],
    registers: [this.registry],
  });

  // --- Alert channels (Slack, Teams, webhooks) ---
  readonly alertDeliveriesTotal = new Counter({
    name: 'alert_deliveries_total',
    help: 'Alert delivery attempts to notification channels',
    labelNames: ['type', 'result'] as const,
    registers: [this.registry],
  });

  // --- Funnel (outside accounts only; see funnel/) ---
  readonly funnelUsers = new Gauge({
    name: 'funnel_users',
    help: 'Outside (non-internal) accounts that reached each funnel stage',
    labelNames: ['stage'] as const,
    registers: [this.registry],
  });

  readonly funnelEventsTotal = new Counter({
    name: 'funnel_events_total',
    help: 'Funnel events recorded for outside (non-internal) accounts',
    labelNames: ['event'] as const,
    registers: [this.registry],
  });

  readonly publicScansTotal = new Counter({
    name: 'public_scans_total',
    help: 'Public (no sign-in) scans by result (ok, refused, error)',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });

  // --- AWS Marketplace ---
  readonly awsMarketplaceSyncsTotal = new Counter({
    name: 'aws_marketplace_syncs_total',
    help: 'AWS Marketplace license syncs by trigger (link, event, reconcile) and result (changed, unchanged, error)',
    labelNames: ['trigger', 'result'] as const,
    registers: [this.registry],
  });

  onModuleInit() {
    collectDefaultMetrics({ register: this.registry });
  }

  async getMetrics(): Promise<string> {
    return this.registry.metrics();
  }
}

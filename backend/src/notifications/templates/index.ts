import { planLabel } from '@krakenkey/shared';
import type {
  CertEmailContext,
  DomainVerificationFailedContext,
  PlanLimitReachedContext,
  WelcomeContext,
  ActivationReminderContext,
  ApiKeyExpiredUseContext,
  OrgInvitationContext,
  DeployFailedContext,
  ConnectorAccessLostContext,
  ConnectorStaleContext,
  PaymentFailedContext,
} from '../email.service';

export interface EmailContent {
  html: string;
  text: string;
}

export interface EmailBranding {
  /** Base URL of the dashboard, e.g. https://app.krakenkey.io */
  appUrl: string;
  /** Absolute URL of the logo image shown in the header. */
  logoUrl: string;
  /** Postal address shown in the footer when set. */
  postalAddress?: string;
}

type Tone = 'success' | 'warning' | 'danger' | 'info';

const TONES: Record<Tone, string> = {
  success: '#16a34a',
  warning: '#d97706',
  danger: '#dc2626',
  info: '#0891b2',
};

const FONT =
  "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO =
  "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";

const SUPPORT_EMAIL = 'support@krakenkey.io';

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Escapes text, renders `backtick` spans as inline code and links email
 * addresses, so clients don't auto-link them in their own colors.
 */
function inline(text: string): string {
  return escapeHtml(text)
    .replace(
      /`([^`]+)`/g,
      `<code style="font-family:${MONO};font-size:13px;background:#f4f4f5;border:1px solid #e4e4e7;border-radius:4px;padding:1px 5px;color:#18181b">$1</code>`,
    )
    .replace(
      /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g,
      '<a href="mailto:$&" style="color:#0e7490;text-decoration:underline">$&</a>',
    );
}

function plain(text: string): string {
  return text.replace(/`([^`]+)`/g, '$1');
}

function formatDate(date: Date): string {
  return date.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

// Content blocks. Each renders to HTML and to plain text from the same input.

type Block =
  | { kind: 'para'; text: string }
  | { kind: 'details'; rows: [string, string, boolean?][] }
  | { kind: 'steps'; title?: string; items: string[] }
  | { kind: 'button'; label: string; href: string };

const para = (text: string): Block => ({ kind: 'para', text });
/** Rows of [label, value, monospace?]. Empty values are dropped. */
const details = (...rows: [string, string | undefined, boolean?][]): Block => ({
  kind: 'details',
  rows: rows.filter((r): r is [string, string, boolean?] => !!r[1]),
});
const steps = (items: string[], title?: string): Block => ({
  kind: 'steps',
  items,
  title,
});
const button = (label: string, href: string): Block => ({
  kind: 'button',
  label,
  href,
});

function blockHtml(block: Block, accent: string): string {
  switch (block.kind) {
    case 'para':
      return `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#3f3f46">${inline(block.text)}</p>`;
    case 'details':
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px;background:#fafafa;border:1px solid #e4e4e7;border-radius:8px">
${block.rows
  .map(([label, value, mono], i) => {
    const sep = i ? 'border-top:1px solid #e4e4e7;' : '';
    const valueStyle = `font-size:14px;color:#18181b;word-break:break-word;${mono ? `font-family:${MONO};font-size:13px;` : ''}`;
    // Long values get the full width under their label so they don't wrap
    // into a narrow column on phones.
    if (value.length > 32) {
      return `<tr><td colspan="2" style="padding:10px 16px;${sep}">
  <div style="font-size:13px;color:#71717a;margin:0 0 4px">${escapeHtml(label)}</div>
  <div style="${valueStyle}">${escapeHtml(value)}</div>
</td></tr>`;
    }
    return `<tr>
  <td style="padding:10px 16px;${sep}font-size:13px;color:#71717a;width:34%;vertical-align:top">${escapeHtml(label)}</td>
  <td style="padding:10px 16px;${sep}vertical-align:top;${valueStyle}">${escapeHtml(value)}</td>
</tr>`;
  })
  .join('\n')}
</table>`;
    case 'steps':
      return `${block.title ? `<p style="margin:0 0 10px;font-size:15px;font-weight:600;color:#18181b">${escapeHtml(block.title)}</p>` : ''}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px">
${block.items
  .map(
    (item, i) => `<tr>
  <td style="width:28px;padding:0 0 10px;vertical-align:top"><div style="width:22px;height:22px;line-height:22px;border-radius:11px;background:${accent};color:#ffffff;font-size:12px;font-weight:600;text-align:center">${i + 1}</div></td>
  <td style="padding:2px 0 10px 8px;font-size:15px;line-height:1.5;color:#3f3f46;vertical-align:top">${inline(item)}</td>
</tr>`,
  )
  .join('\n')}
</table>`;
    case 'button':
      return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px">
<tr><td style="border-radius:6px;background:#0e7490">
  <a href="${escapeHtml(block.href)}" style="display:inline-block;padding:12px 22px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px">${escapeHtml(block.label)}</a>
</td></tr>
</table>`;
  }
}

function blockText(block: Block): string {
  switch (block.kind) {
    case 'para':
      return plain(block.text);
    case 'details': {
      const width = Math.max(...block.rows.map(([l]) => l.length)) + 2;
      return block.rows
        .map(([l, v]) => `${(l + ':').padEnd(width)}${v}`)
        .join('\n');
    }
    case 'steps':
      return [
        ...(block.title ? [block.title] : []),
        ...block.items.map((s, i) => `${i + 1}. ${plain(s)}`),
      ].join('\n');
    case 'button':
      return `${block.label}: ${block.href}`;
  }
}

interface EmailSpec {
  tone: Tone;
  /** Short status label above the title. */
  label: string;
  title: string;
  /** Inbox preview text shown after the subject line. */
  preheader: string;
  blocks: Block[];
  /** Why the recipient got this email; shown in the footer. */
  reason: string;
  /** Whether the footer links to notification settings. */
  manageable?: boolean;
}

function render(spec: EmailSpec, brand: EmailBranding): EmailContent {
  const accent = TONES[spec.tone];
  const settingsUrl = `${brand.appUrl}/settings`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(spec.title)}</title>
</head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:${FONT};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${escapeHtml(spec.preheader)}${'&#847;&zwnj;&nbsp;'.repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f4f5">
<tr><td align="center" style="padding:32px 16px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px">
    <tr><td style="background:#18181b;border-radius:10px 10px 0 0;padding:18px 28px">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
        <td style="vertical-align:middle"><img src="${escapeHtml(brand.logoUrl)}" width="36" height="36" alt="" style="display:block;border:0"></td>
        <td style="vertical-align:middle;padding-left:10px;font-size:18px;font-weight:600;color:#fafafa;letter-spacing:-0.01em">KrakenKey</td>
      </tr></table>
    </td></tr>
    <tr><td style="height:4px;line-height:4px;font-size:0;background:${accent}">&nbsp;</td></tr>
    <tr><td style="background:#ffffff;border:1px solid #e4e4e7;border-top:0;border-radius:0 0 10px 10px;padding:28px 28px 8px">
      <p style="margin:0 0 6px;font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:${accent}">${escapeHtml(spec.label)}</p>
      <h1 style="margin:0 0 20px;font-size:22px;line-height:1.3;font-weight:600;color:#18181b">${escapeHtml(spec.title)}</h1>
      ${spec.blocks.map((b) => blockHtml(b, accent)).join('\n      ')}
    </td></tr>
    <tr><td style="padding:20px 28px 0;font-size:12px;line-height:1.6;color:#71717a">
      <p style="margin:0 0 8px">${escapeHtml(spec.reason)}${spec.manageable ? ` <a href="${escapeHtml(settingsUrl)}" style="color:#0e7490;text-decoration:underline">Manage email notifications</a>.` : ''}</p>
      <p style="margin:0">KrakenKey LLC${brand.postalAddress ? ` &middot; ${escapeHtml(brand.postalAddress)}` : ''} &middot; <a href="https://krakenkey.io" style="color:#71717a;text-decoration:underline">krakenkey.io</a> &middot; <a href="mailto:${SUPPORT_EMAIL}" style="color:#71717a;text-decoration:underline">${SUPPORT_EMAIL}</a></p>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    spec.title,
    '',
    ...spec.blocks.flatMap((b) => [blockText(b), '']),
    '--',
    spec.reason +
      (spec.manageable ? ` Manage email notifications: ${settingsUrl}` : ''),
    [
      'KrakenKey LLC',
      brand.postalAddress,
      'https://krakenkey.io',
      SUPPORT_EMAIL,
    ]
      .filter(Boolean)
      .join(' | '),
    '',
  ].join('\n');

  return { html, text };
}

const CERT_REASON =
  'You received this because certificate notifications are on for your KrakenKey account.';
const ACCOUNT_REASON = 'You received this email about your KrakenKey account.';
const CONNECTOR_REASON =
  'You received this because connector notifications are on for your KrakenKey account.';
const SECURITY_REASON =
  'This is a security notice about your KrakenKey account and is always sent.';
const BILLING_REASON =
  'This is a billing notice about your KrakenKey account and is always sent.';

function certRows(ctx: CertEmailContext, expiryLabel = 'Valid until') {
  return details(
    ['Domain', ctx.commonName, true],
    ['Certificate ID', String(ctx.certId), true],
    [expiryLabel, ctx.expiresAt ? formatDate(ctx.expiresAt) : undefined],
  );
}

export function certIssuedTemplate(
  ctx: CertEmailContext,
  brand: EmailBranding,
): EmailContent {
  return render(
    {
      tone: 'success',
      label: 'Certificate issued',
      title: `Your certificate for ${ctx.commonName} is ready`,
      preheader: `Download it from the dashboard or with krakenkey cert download ${ctx.certId}.`,
      blocks: [
        para(
          `Hi ${ctx.username}, your TLS certificate has been issued and is ready to download.`,
        ),
        certRows(ctx),
        button('View certificate', `${brand.appUrl}/dashboard/certificates`),
        para(
          `From the CLI, run \`krakenkey cert download ${ctx.certId}\`. Most web servers want the full chain file.`,
        ),
      ],
      reason: CERT_REASON,
      manageable: true,
    },
    brand,
  );
}

export function certRenewedTemplate(
  ctx: CertEmailContext,
  brand: EmailBranding,
): EmailContent {
  return render(
    {
      tone: 'success',
      label: 'Certificate renewed',
      title: `${ctx.commonName} has been renewed`,
      preheader: ctx.expiresAt
        ? `The new certificate is valid until ${formatDate(ctx.expiresAt)}.`
        : 'Your renewed certificate is ready to download.',
      blocks: [
        para(
          `Hi ${ctx.username}, your TLS certificate has been renewed. The private key is unchanged, so only the certificate file needs replacing.`,
        ),
        certRows(ctx),
        button('View certificate', `${brand.appUrl}/dashboard/certificates`),
        para(
          'If you install certificates yourself, download the new one and reload your server. Tools that use the KrakenKey CLI or GitHub Action pick it up on their next run.',
        ),
      ],
      reason: CERT_REASON,
      manageable: true,
    },
    brand,
  );
}

/** What the owner of an expiring certificate has to do, if anything. */
function expiryAdvice(ctx: CertEmailContext): string {
  const renewNow = `renew it from the dashboard or run \`krakenkey cert renew ${ctx.certId}\``;
  switch (ctx.renewal) {
    case 'connector':
      return "Your connector renews this certificate, and normally does so well before this point. Check that it is running and that the dashboard doesn't show an error for it.";
    case 'paused':
      return `KrakenKey won't renew this certificate: auto-renewal on your account is paused until you confirm it in the dashboard. Confirm it there, or ${renewNow}.`;
    case 'off':
      return `Auto-renewal is off for this certificate, so KrakenKey won't renew it. If you still use it, ${renewNow}.`;
    default:
      return "KrakenKey renews this certificate before then and you don't need to do anything. If the renewal fails, we'll email you.";
  }
}

export function certExpiryWarningTemplate(
  ctx: CertEmailContext,
  brand: EmailBranding,
): EmailContent {
  const days = ctx.daysUntilExpiry ?? 0;
  const when =
    days < 1
      ? 'in less than a day'
      : days === 1
        ? 'tomorrow'
        : `in ${days} days`;
  return render(
    {
      tone: 'warning',
      label: 'Expiring soon',
      title: `${ctx.commonName} expires ${when}`,
      preheader: `Renew it before ${ctx.expiresAt ? formatDate(ctx.expiresAt) : 'it expires'} to avoid downtime.`,
      blocks: [
        para(
          `Hi ${ctx.username}, your TLS certificate expires ${when}. Once it expires, browsers and API clients will refuse to connect.`,
        ),
        certRows(ctx, 'Expires'),
        para(expiryAdvice(ctx)),
        button('Review certificate', `${brand.appUrl}/dashboard/certificates`),
      ],
      reason: CERT_REASON,
      manageable: true,
    },
    brand,
  );
}

export function certFailedTemplate(
  ctx: CertEmailContext,
  brand: EmailBranding,
): EmailContent {
  const connector = ctx.retryBy === 'connector';
  return render(
    {
      tone: 'danger',
      label: 'Issuance failed',
      title: `We couldn't issue a certificate for ${ctx.commonName}`,
      preheader: connector
        ? 'Automatic retries didn’t succeed. Check DNS.'
        : 'Automatic retries didn’t succeed. Check DNS, then retry.',
      blocks: [
        para(
          `Hi ${ctx.username}, we tried several times to issue your TLS certificate and each attempt failed.`,
        ),
        details(
          ['Domain', ctx.commonName, true],
          ['Certificate ID', String(ctx.certId), true],
          ['Error', ctx.errorMessage, true],
        ),
        para(
          connector
            ? 'Check that the `_acme-challenge` CNAME record for this domain is still in place. Your connector requests the certificate again on its own, on one of its next checks.'
            : `Check that the \`_acme-challenge\` CNAME record for this domain is still in place, then retry from the dashboard or run \`krakenkey cert retry ${ctx.certId}\`.`,
        ),
        button(
          connector ? 'Review certificate' : 'Retry from dashboard',
          `${brand.appUrl}/dashboard/certificates`,
        ),
      ],
      reason: CERT_REASON,
      manageable: true,
    },
    brand,
  );
}

/**
 * A renewal failed for good, but the current certificate hasn't expired
 * and stays in place (ctx.expiresAt is its expiry).
 */
export function certRenewalFailedTemplate(
  ctx: CertEmailContext,
  brand: EmailBranding,
): EmailContent {
  const until = ctx.expiresAt ? formatDate(ctx.expiresAt) : null;
  const after = ctx.retryAt ? formatDate(ctx.retryAt) : null;
  const current = ctx.replacementRequested
    ? `Your current certificate stays in place${until ? ` until it expires on ${until}` : ''}, but the CA has asked for it to be replaced early, so renew it as soon as you can.`
    : `Your current certificate stays in place${until ? ` and is valid until ${until}` : ''}, so nothing you have deployed changes.`;
  const next =
    ctx.retryBy === 'connector'
      ? `Your connector renews it again on its next check${after ? ` after ${after}` : ''}.`
      : ctx.retryBy === 'krakenkey'
        ? `KrakenKey also renews it again on its own once it is due for renewal${after ? `, not before ${after}` : ''}.`
        : 'Auto-renewal is off for this certificate, so renew it again yourself.';
  return render(
    {
      tone: 'danger',
      label: 'Renewal failed',
      title: `We couldn't renew the certificate for ${ctx.commonName}`,
      preheader: until
        ? `Your current certificate stays in place until ${until}. Fix the cause, then renew again.`
        : 'Your current certificate stays in place. Fix the cause, then renew again.',
      blocks: [
        para(
          `Hi ${ctx.username}, the renewal of your TLS certificate failed. ${current}`,
        ),
        details(
          ['Domain', ctx.commonName, true],
          ['Certificate ID', String(ctx.certId), true],
          ['Valid until', until ?? undefined],
          ['Error', ctx.errorMessage, true],
        ),
        para(
          `Check that the \`_acme-challenge\` CNAME record for this domain is still in place, then renew from the dashboard or run \`krakenkey cert renew ${ctx.certId}\`. ${next}`,
        ),
        button(
          'Renew from dashboard',
          `${brand.appUrl}/dashboard/certificates`,
        ),
      ],
      reason: CERT_REASON,
      manageable: true,
    },
    brand,
  );
}

export function certRevokedTemplate(
  ctx: CertEmailContext,
  brand: EmailBranding,
): EmailContent {
  return render(
    {
      tone: 'danger',
      label: 'Certificate revoked',
      title: `The certificate for ${ctx.commonName} was revoked`,
      preheader:
        'Clients will stop trusting it. Replace it if it is still in use.',
      blocks: [
        para(
          `Hi ${ctx.username}, your TLS certificate has been revoked. Clients that check revocation will stop trusting it, so replace it anywhere it's still installed.`,
        ),
        details(
          ['Domain', ctx.commonName, true],
          ['Certificate ID', String(ctx.certId), true],
        ),
        para(
          `If you didn't revoke this certificate, review your API keys and contact ${SUPPORT_EMAIL} right away.`,
        ),
        button('View certificates', `${brand.appUrl}/dashboard/certificates`),
      ],
      reason: CERT_REASON,
      manageable: true,
    },
    brand,
  );
}

export function planLimitReachedTemplate(
  ctx: PlanLimitReachedContext,
  brand: EmailBranding,
): EmailContent {
  const plan = planLabel(ctx.plan);
  return render(
    {
      tone: 'warning',
      label: 'Plan limit reached',
      title: `An automatic action was skipped`,
      preheader: `Your ${plan} plan has reached its limit for ${ctx.resourceType}.`,
      blocks: [
        para(
          `Hi ${ctx.username}, KrakenKey skipped an automatic action because your ${plan} plan has reached its limit.`,
        ),
        details(
          ['Limit', ctx.resourceType],
          ['Usage', `${ctx.current} of ${ctx.limit}`],
          ['Plan', plan],
        ),
        para(
          'Upgrade your plan to raise the limit, or free up capacity by removing resources you no longer need.',
        ),
        button('View plans', `${brand.appUrl}/dashboard/billing`),
      ],
      reason: ACCOUNT_REASON,
      manageable: true,
    },
    brand,
  );
}

export function domainVerificationFailedTemplate(
  ctx: DomainVerificationFailedContext,
  brand: EmailBranding,
): EmailContent {
  if (ctx.leftOrganization) {
    return render(
      {
        tone: 'warning',
        label: 'Verification needed',
        title: `Verify ${ctx.hostname} again`,
        preheader:
          'You left an organization. Your certificates for this domain will not renew until it is verified again.',
        blocks: [
          para(
            `Hi ${ctx.username}, you are no longer a member of ${ctx.leftOrganization}. The domain ${ctx.hostname} stays in your account, but you have to show again that you control it, with a new TXT record.`,
          ),
          para(
            'Your existing certificates keep working. They are not renewed, and you cannot request new ones for this domain, until it is verified again.',
          ),
          details(
            ['Domain', ctx.hostname, true],
            ['Record type', 'TXT'],
            ['New value', ctx.verificationCode, true],
          ),
          para(
            'Replace the old record in your DNS with the new value, then verify the domain. If the domain is not yours to manage any more, delete it from your account.',
          ),
          button('Go to domains', `${brand.appUrl}/dashboard/domains`),
        ],
        reason: ACCOUNT_REASON,
        manageable: true,
      },
      brand,
    );
  }
  if (ctx.dnsError) {
    const days = ctx.failedChecks ?? 3;
    return render(
      {
        tone: 'danger',
        label: 'Verification lost',
        title: `${ctx.hostname} is no longer verified`,
        preheader: `We could not look up the DNS TXT record for ${days} days. New certificates are blocked until the domain is verified again.`,
        blocks: [
          para(
            `Hi ${ctx.username}, our daily check could not look up the DNS records for ${ctx.hostname} on ${days} days in a row, so the domain has been marked as unverified. The DNS servers did not give an answer (last error: ${ctx.dnsError}); this usually means the domain's nameservers are not responding or DNSSEC validation is failing.`,
          ),
          para(
            'Existing certificates keep working, but new certificate requests for this domain are blocked until it is verified again.',
          ),
          details(
            ['Domain', ctx.hostname, true],
            ['Record type', 'TXT'],
            ['Expected value', ctx.verificationCode, true],
            ['Last DNS error', ctx.dnsError, true],
          ),
          para(
            "Check that the domain's DNS answers and the record is still in place, then verify the domain again.",
          ),
          button('Go to domains', `${brand.appUrl}/dashboard/domains`),
        ],
        reason: ACCOUNT_REASON,
        manageable: true,
      },
      brand,
    );
  }
  return render(
    {
      tone: 'danger',
      label: 'Verification lost',
      title: `${ctx.hostname} is no longer verified`,
      preheader:
        'The DNS TXT record is missing. New certificates are blocked until it is restored.',
      blocks: [
        para(
          `Hi ${ctx.username}, our daily check could no longer find the verification TXT record for ${ctx.hostname}, so the domain has been marked as unverified.`,
        ),
        para(
          'Existing certificates keep working, but new certificate requests for this domain are blocked until it is verified again.',
        ),
        details(
          ['Domain', ctx.hostname, true],
          ['Record type', 'TXT'],
          ['Expected value', ctx.verificationCode, true],
        ),
        para('Add the record back to your DNS, then verify the domain again.'),
        button('Go to domains', `${brand.appUrl}/dashboard/domains`),
      ],
      reason: ACCOUNT_REASON,
      manageable: true,
    },
    brand,
  );
}

export function welcomeTemplate(
  ctx: WelcomeContext,
  brand: EmailBranding,
): EmailContent {
  return render(
    {
      tone: 'info',
      label: 'New account',
      title: 'Welcome to KrakenKey',
      preheader:
        'Three steps to your first certificate. It takes about five minutes.',
      blocks: [
        para(
          `Hi ${ctx.username}, thanks for signing up. KrakenKey issues, renews and monitors your TLS certificates so they don't expire on you.`,
        ),
        steps(
          [
            'Add a domain and verify it with a DNS TXT record.',
            'Add the `_acme-challenge` CNAME so KrakenKey can answer certificate challenges.',
            'Issue your first certificate. Your private key is created on your device and never leaves it.',
          ],
          'Get started in three steps',
        ),
        button('Add your first domain', `${brand.appUrl}/dashboard/domains`),
        para(
          `Questions or feedback? Write to ${SUPPORT_EMAIL}. We read every message.`,
        ),
      ],
      reason: ACCOUNT_REASON,
      manageable: true,
    },
    brand,
  );
}

export function activationReminderTemplate(
  ctx: ActivationReminderContext,
  brand: EmailBranding,
): EmailContent {
  return render(
    {
      tone: 'info',
      label: 'Getting started',
      title: 'Your first certificate is five minutes away',
      preheader: "You haven't added a domain yet. Here's how to start.",
      blocks: [
        para(
          `Hi ${ctx.username}, you signed up for KrakenKey but haven't added a domain yet. That's the first step, and it takes about five minutes.`,
        ),
        steps([
          'Add your domain in the dashboard.',
          'Add the TXT and CNAME records it shows you to your DNS.',
          'Click Verify, and you can start requesting certificates.',
        ]),
        button('Add your first domain', `${brand.appUrl}/dashboard/domains`),
        para(`Stuck on a step? Write to ${SUPPORT_EMAIL} and we'll help.`),
      ],
      reason: ACCOUNT_REASON,
      manageable: true,
    },
    brand,
  );
}

export function autoRenewalPausedTemplate(
  ctx: { username: string },
  brand: EmailBranding,
): EmailContent {
  return render(
    {
      tone: 'warning',
      label: 'Action required',
      title: 'Auto-renewal is paused',
      preheader: 'Confirm in the dashboard to keep your certificates renewing.',
      blocks: [
        para(
          `Hi ${ctx.username}, auto-renewal on your account is paused because it hasn't been confirmed in the last six months.`,
        ),
        para(
          'Your certificates are safe. Nothing has been revoked or deleted, and auto-renewal resumes as soon as you confirm.',
        ),
        button('Keep auto-renewal on', `${brand.appUrl}/dashboard`),
        para(
          "If you don't need auto-renewal anymore, you can ignore this email and turn it back on from the dashboard later.",
        ),
      ],
      reason: ACCOUNT_REASON,
      manageable: true,
    },
    brand,
  );
}

export function apiKeyExpiredUseTemplate(
  ctx: ApiKeyExpiredUseContext,
  brand: EmailBranding,
): EmailContent {
  return render(
    {
      tone: 'danger',
      label: 'Security notice',
      title: 'An expired API key was used',
      preheader: `Someone tried to use the expired key "${ctx.keyName}". The request was rejected.`,
      blocks: [
        para(
          `Hi ${ctx.username}, an expired API key on your account was just used to make a request. We rejected it, but it usually means the key is still configured somewhere, or that it has leaked.`,
        ),
        details(
          ['Key name', ctx.keyName],
          ['Key ID', ctx.keyId, true],
          ['Source IP', ctx.ip, true],
        ),
        para(
          "If it's one of your own systems, switch it to a current key. If you don't recognize the activity, delete the key and review your account.",
        ),
        button('Manage API keys', `${brand.appUrl}/dashboard/api-keys`),
      ],
      reason: SECURITY_REASON,
    },
    brand,
  );
}

export function orgInvitationTemplate(
  ctx: OrgInvitationContext,
  brand: EmailBranding,
): EmailContent {
  return render(
    {
      tone: 'info',
      label: 'Organization invitation',
      title: `Join ${ctx.organizationName}?`,
      preheader: `${ctx.inviterName} invited you to join ${ctx.organizationName}. Nothing changes unless you accept.`,
      blocks: [
        para(
          `Hi ${ctx.username}, ${ctx.inviterName} invited you to join the organization ${ctx.organizationName} on KrakenKey. Nothing changes unless you accept.`,
        ),
        details(
          ['Organization', ctx.organizationName],
          ['Role', ctx.role],
          ['Expires', formatDate(ctx.expiresAt)],
        ),
        para(
          "If you join, the organization's members can see your domains, certificates and endpoints and request certificates for your verified domains. If the organization is deleted, your domains and certificates move to its owner. Only accept if you know and trust this organization.",
        ),
        para(
          'Open this link to see the invitation and accept it. It works once, only for your account. Do not forward this email.',
        ),
        // After the "#", so browsers don't send the token to the server or
        // to other sites
        button(
          'Review invitation',
          `${brand.appUrl}/invitation#token=${ctx.token}`,
        ),
      ],
      reason: ACCOUNT_REASON,
    },
    brand,
  );
}

export function paymentFailedTemplate(
  ctx: PaymentFailedContext,
  brand: EmailBranding,
): EmailContent {
  const plan = planLabel(ctx.plan);
  const until = formatDate(ctx.graceEndsAt);
  const subject = ctx.organizationName
    ? `the ${ctx.organizationName} organization's ${plan} subscription`
    : `your ${plan} subscription`;
  return render(
    {
      tone: 'danger',
      label: 'Payment failed',
      title: 'Your last payment failed',
      preheader: `Update your payment method by ${until} to keep your ${plan} limits.`,
      blocks: [
        para(
          `Hi ${ctx.username}, we couldn't charge your payment method for ${subject}. We'll retry the payment over the next few days.`,
        ),
        para(
          `Your ${plan} limits, including the renewal window for your certificates, stay in place until ${until}. If the payment still hasn't gone through by then, your account moves to the Starter plan limits.`,
        ),
        details(['Plan', plan], ['Paid limits end', until]),
        button('Update payment method', `${brand.appUrl}/dashboard/billing`),
        para(
          `If you've already updated your payment method, you can ignore this email. Questions? Write to ${SUPPORT_EMAIL}.`,
        ),
      ],
      reason: BILLING_REASON,
    },
    brand,
  );
}

/** How long ago, in words: "3 days", "26 hours". */
function ago(date: Date, now = new Date()): string {
  const hours = Math.max(
    1,
    Math.floor((now.getTime() - date.getTime()) / 3_600_000),
  );
  if (hours < 48) return `${hours} hours`;
  return `${Math.floor(hours / 24)} days`;
}

function stateLabel(state: string): string {
  return state === 'rolled_back' ? 'Rolled back' : 'Failed';
}

export function deployFailedTemplate(
  ctx: DeployFailedContext,
  brand: EmailBranding,
): EmailContent {
  const one = ctx.total === 1 && ctx.failures.length === 1;
  const first = ctx.failures[0];
  const certName = (f: (typeof ctx.failures)[number]) =>
    f.commonName ?? `certificate #${f.certificateId}`;
  const blocks = one
    ? [
        para(
          `Hi ${ctx.username}, the connector ${ctx.connectorName} could not install a certificate on one of its targets${first.state === 'rolled_back' ? ' and rolled the target back to its previous certificate' : ''}.`,
        ),
        details(
          ['Connector', ctx.connectorName],
          ['Client', ctx.clientLabel ?? undefined],
          ['Certificate', certName(first), true],
          ['Certificate ID', String(first.certificateId), true],
          ['Target', first.label, true],
          ['State', stateLabel(first.state)],
          ['Error', first.error ?? undefined, true],
          ['Serial', first.serial ?? undefined, true],
        ),
      ]
    : [
        para(
          `Hi ${ctx.username}, the connector ${ctx.connectorName} could not install certificates on ${ctx.total} targets.`,
        ),
        details(
          ['Connector', ctx.connectorName],
          ['Client', ctx.clientLabel ?? undefined],
        ),
        ...ctx.failures.map((f) =>
          details(
            [
              'Certificate',
              f.commonName
                ? `${f.commonName} (#${f.certificateId})`
                : certName(f),
              true,
            ],
            ['Target', f.label, true],
            ['State', stateLabel(f.state)],
            ['Error', f.error ?? undefined, true],
          ),
        ),
        ...(ctx.total > ctx.failures.length
          ? [
              para(
                `${ctx.total - ctx.failures.length} more not shown. Each certificate's page lists where it is deployed.`,
              ),
            ]
          : []),
      ];
  return render(
    {
      tone: 'danger',
      label: 'Deployment failed',
      title: one
        ? `${certName(first)} was not deployed to ${first.label}`
        : `Deployment failed on ${ctx.total} targets`,
      preheader: `The connector ${ctx.connectorName} reported a failed deployment.`,
      blocks: [
        ...blocks,
        ...(ctx.heldBack
          ? [
              para(
                `${ctx.heldBack} more failed deployment${ctx.heldBack === 1 ? '' : 's'} on this connector since the last email were not emailed separately. Deployment emails go out at most once an hour per connector.`,
              ),
            ]
          : []),
        para(
          'Check the connector logs on that machine for details. The connector retries on its next run. A target alerts at most once every 6 hours.',
        ),
        button('View certificates', `${brand.appUrl}/dashboard/certificates`),
      ],
      reason: CONNECTOR_REASON,
      manageable: true,
    },
    brand,
  );
}

/** Certificates listed in one connector access email. */
const MAX_LOST_CERTIFICATES = 50;

export function connectorAccessLostTemplate(
  ctx: ConnectorAccessLostContext,
  brand: EmailBranding,
): EmailContent {
  const one = ctx.certificates.length === 1;
  const more = ctx.certificates.length - MAX_LOST_CERTIFICATES;
  return render(
    {
      tone: 'warning',
      label: 'Renewal stopped',
      title: one
        ? 'A certificate is no longer renewed by its connector'
        : `${ctx.certificates.length} certificates are no longer renewed by their connectors`,
      preheader: 'Set up another connector for them before they expire.',
      blocks: [
        para(
          `Hi ${ctx.username}, because ${ctx.reason}, ${one ? 'this certificate can no longer be renewed by the connector that managed it' : 'these certificates can no longer be renewed by the connectors that managed them'}:`,
        ),
        ...ctx.certificates
          .slice(0, MAX_LOST_CERTIFICATES)
          .map((c) =>
            details(
              ['Certificate', c.certificateName, true],
              ['Connector', c.connectors.join(', ')],
            ),
          ),
        ...(more > 0 ? [para(`And ${more} more.`)] : []),
        para(
          `${one ? 'It stays' : 'They stay'} valid until ${one ? 'it expires' : 'they expire'}. To keep ${one ? 'it' : 'them'} renewed, add ${one ? 'it' : 'them'} to a connector in your account.`,
        ),
        button('View certificates', `${brand.appUrl}/dashboard/certificates`),
      ],
      reason: ACCOUNT_REASON,
      manageable: true,
    },
    brand,
  );
}

export function connectorStaleTemplate(
  ctx: ConnectorStaleContext,
  brand: EmailBranding,
): EmailContent {
  const one = ctx.connectors.length === 1;
  const c = ctx.connectors[0];
  const rows = (x: (typeof ctx.connectors)[number]) =>
    details(
      ['Connector', x.name],
      ['Client', x.clientLabel ?? undefined],
      [
        'Last seen',
        x.lastSeenAt
          ? `${formatDate(x.lastSeenAt)} (${ago(x.lastSeenAt)} ago)`
          : 'never',
      ],
      ['Version', x.version ?? undefined, true],
    );
  return render(
    {
      tone: 'warning',
      label: 'Connector offline',
      title: one
        ? `${c.name} hasn't checked in for a day`
        : `${ctx.connectors.length} connectors haven't checked in for a day`,
      preheader:
        'Certificates it manages will not be renewed or installed until it is back.',
      blocks: [
        para(
          one
            ? `Hi ${ctx.username}, the connector ${c.name} hasn't contacted KrakenKey for more than 24 hours. While it is offline, the certificates it manages are not renewed or installed.`
            : `Hi ${ctx.username}, these connectors haven't contacted KrakenKey for more than 24 hours. While they are offline, the certificates they manage are not renewed or installed.`,
        ),
        ...ctx.connectors.map(rows),
        para(
          'Check that the machine is running, that the connector service is started, and that it can reach the KrakenKey API. If you retired it, revoke it in the dashboard.',
        ),
        button('View connectors', `${brand.appUrl}/dashboard/connectors`),
        para(
          'You get this once per outage. It is sent again only if the connector comes back and then goes quiet again.',
        ),
      ],
      reason: CONNECTOR_REASON,
      manageable: true,
    },
    brand,
  );
}

/**
 * Plain operator notice (funnel events, weekly digest) sent to
 * KK_OPS_NOTIFY_EMAIL: preformatted text, no branding.
 */
export function opsNotificationTemplate(text: string): EmailContent {
  return {
    text,
    html: `<pre style="font-family:${MONO};font-size:13px;line-height:1.5;white-space:pre-wrap">${escapeHtml(text)}</pre>`,
  };
}

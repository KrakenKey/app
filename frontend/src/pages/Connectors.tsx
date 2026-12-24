import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Plug, Plus } from 'lucide-react';
import type { Connector, CreateConnectorResponse } from '@krakenkey/shared';
import * as connectorService from '../services/connectorService';
import { useAsyncData } from '../hooks/useAsyncData';
import { usePlanLimit } from '../hooks/usePlanLimit';
import { formatRelative } from '../utils/connectors';
import { plural } from '../utils/apiKeyAccess';
import { toast } from '../utils/toast';
import { ConnectorStatusBadge } from '../components/connectors/ConnectorBadges';
import { CreateConnectorModal } from '../components/connectors/CreateConnectorModal';
import { EnrollmentTokenPanel } from '../components/connectors/EnrollmentTokenPanel';
import { Card } from '../components/ui/Card';
import { Button } from '../components/ui/Button';
import { Badge } from '../components/ui/Badge';
import {
  Table,
  TableHeader,
  TableRow,
  TableHead,
  TableCell,
} from '../components/ui/Table';
import { PageHeader } from '../components/ui/PageHeader';
import { EmptyState } from '../components/ui/EmptyState';
import { LoadError } from '../components/ui/LoadError';

function DeployedCell({ connector }: { connector: Connector }) {
  const summary = connector.deploymentSummary;
  if (!summary || summary.targets === 0) {
    return <span className="text-zinc-500">None yet</span>;
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span title={plural(summary.targets, 'target')}>
        {plural(summary.certificates, 'certificate')}
      </span>
      {summary.failing > 0 && (
        <Badge variant="danger">{summary.failing} failing</Badge>
      )}
    </div>
  );
}

export default function Connectors() {
  const { data, loading, error, reload, update } = useAsyncData(
    connectorService.fetchConnectors,
  );
  const connectors = data ?? [];
  const [createOpen, setCreateOpen] = useState(false);
  const [created, setCreated] = useState<{
    name: string;
    token: string;
    expiresAt: string;
  } | null>(null);

  const activeCount = connectors.filter((c) => !c.revokedAt).length;
  const plan = usePlanLimit('connectors', activeCount);
  const atLimit = plan.atLimit;

  const handleCreated = ({
    connector,
    enrollmentToken,
    expiresAt,
  }: CreateConnectorResponse) => {
    setCreateOpen(false);
    setCreated({
      name: connector.name,
      token: enrollmentToken,
      expiresAt,
    });
    update((prev) => [
      {
        ...connector,
        deploymentSummary: { certificates: 0, targets: 0, failing: 0 },
      },
      ...prev,
    ]);
    toast.success(`Connector "${connector.name}" created!`);
  };

  const header = (
    <PageHeader
      title="Connectors"
      description="Agents on your own servers that keep private keys there, renew certificates and install them."
      actions={
        <Button
          variant="primary"
          icon={<Plus className="w-3.5 h-3.5" />}
          onClick={() => setCreateOpen(true)}
          disabled={!data || atLimit}
        >
          New Connector
        </Button>
      }
    />
  );

  if (!data) {
    return (
      <div>
        {header}
        {error ? (
          <Card>
            <LoadError
              what="your connectors"
              onRetry={() => void reload()}
              loading={loading}
            />
          </Card>
        ) : (
          <p className="text-zinc-400">Loading connectors...</p>
        )}
      </div>
    );
  }

  return (
    <div>
      {header}

      {created && (
        <EnrollmentTokenPanel
          connectorName={created.name}
          token={created.token}
          expiresAt={created.expiresAt}
          onDismiss={() => setCreated(null)}
        />
      )}

      <Card>
        <h3 className="text-sm font-medium text-zinc-400 mb-4">
          Your Connectors ({plan.used} of {plan.limitText})
        </h3>

        {connectors.length === 0 ? (
          <EmptyState
            icon={<Plug className="w-8 h-8" />}
            title="No connectors yet"
            description="Create one, then enroll it on a server with the token you get. It renews the certificates you give it and installs them there."
            action={
              <Button
                size="sm"
                variant="secondary"
                icon={<Plus className="w-3.5 h-3.5" />}
                onClick={() => setCreateOpen(true)}
              >
                New Connector
              </Button>
            }
          />
        ) : (
          <Table stacked>
            <TableHeader className="max-sm:sr-only">
              <TableHead>Name</TableHead>
              <TableHead>Client</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Version</TableHead>
              <TableHead>Last seen</TableHead>
              <TableHead>Deployed</TableHead>
            </TableHeader>
            <tbody role="rowgroup">
              {connectors.map((connector) => (
                <TableRow
                  stacked
                  key={connector.id}
                  // The card around the table already has padding.
                  className={`max-sm:px-0! ${connector.revokedAt ? 'opacity-60' : ''}`}
                >
                  <TableCell className="font-medium text-zinc-200 max-sm:wrap-anywhere">
                    <Link
                      to={`/dashboard/connectors/${connector.id}`}
                      className="hover:text-cyan-400 transition-colors"
                    >
                      {connector.name}
                    </Link>
                  </TableCell>
                  <TableCell label="Client">
                    {connector.clientLabel ?? (
                      <span className="text-zinc-500">&mdash;</span>
                    )}
                  </TableCell>
                  <TableCell className="max-sm:col-start-2 max-sm:row-start-1">
                    <ConnectorStatusBadge connector={connector} />
                  </TableCell>
                  <TableCell label="Version">
                    {connector.version ? (
                      <span className="font-mono text-xs">
                        {connector.version}
                      </span>
                    ) : (
                      <span className="text-zinc-500">&mdash;</span>
                    )}
                  </TableCell>
                  <TableCell label="Last seen">
                    {connector.lastSeenAt ? (
                      <span
                        title={new Date(connector.lastSeenAt).toLocaleString()}
                      >
                        {formatRelative(connector.lastSeenAt)}
                      </span>
                    ) : (
                      <span className="text-zinc-500">Never</span>
                    )}
                  </TableCell>
                  <TableCell label="Deployed">
                    <DeployedCell connector={connector} />
                  </TableCell>
                </TableRow>
              ))}
            </tbody>
          </Table>
        )}
        {atLimit && (
          <p className="text-xs text-zinc-500 mt-3">
            Your plan includes {plan.limitText} active connector
            {plan.limit === 1 ? '' : 's'}. Revoke one to add another.
            {plan.hint && (
              <>
                {' '}
                {plan.hint}{' '}
                <Link to="/dashboard/billing" className="text-cyan-300">
                  See plans
                </Link>
              </>
            )}
          </p>
        )}
        {connectors.length > activeCount && (
          <p className="text-xs text-zinc-500 mt-3">
            Revoked connectors stay listed so you can see what they deployed.
          </p>
        )}
      </Card>

      <CreateConnectorModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={handleCreated}
      />
    </div>
  );
}

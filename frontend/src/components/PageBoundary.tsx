import { Component, Suspense, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { RefreshCw } from 'lucide-react';
import { Button } from './ui/Button';

interface LoadErrorBoundaryProps {
  children: ReactNode;
  /** What did not load, as the message names it. */
  what: string;
  /** The error is cleared when this changes. */
  resetKey?: string;
}

interface LoadErrorBoundaryState {
  failed: boolean;
  resetKey?: string;
}

/** Shows a message and a reload button in place of what failed to render. */
export class LoadErrorBoundary extends Component<
  LoadErrorBoundaryProps,
  LoadErrorBoundaryState
> {
  state: LoadErrorBoundaryState = {
    failed: false,
    resetKey: this.props.resetKey,
  };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    props: LoadErrorBoundaryProps,
    state: LoadErrorBoundaryState,
  ) {
    return props.resetKey === state.resetKey
      ? null
      : { failed: false, resetKey: props.resetKey };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="mx-auto max-w-md px-4 py-16 text-center">
        <p className="text-sm font-semibold text-zinc-100">
          Couldn't load {this.props.what}
        </p>
        <p className="mt-1.5 mb-5 text-sm text-zinc-400">
          KrakenKey may have been updated since you opened this tab, or your
          connection dropped. Reload to try again.
        </p>
        <Button
          icon={<RefreshCw className="w-4 h-4" />}
          onClick={() => window.location.reload()}
        >
          Reload
        </Button>
      </div>
    );
  }
}

/**
 * Around lazily loaded pages: `fallback` while one loads, and a way to
 * recover when it can't be loaded or fails to render. Opening another page
 * clears the error.
 */
export function PageBoundary({
  children,
  fallback,
}: {
  children: ReactNode;
  fallback: ReactNode;
}) {
  const { pathname } = useLocation();
  return (
    <LoadErrorBoundary what="this page" resetKey={pathname}>
      <Suspense fallback={fallback}>{children}</Suspense>
    </LoadErrorBoundary>
  );
}

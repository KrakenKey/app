import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Button } from './Button';
import { EmptyState } from './EmptyState';

interface LoadErrorProps {
  /** Finishes "Couldn't load ...": "your certificates". */
  what: string;
  onRetry: () => void;
  /** The retry is running. */
  loading: boolean;
}

/** In place of a list that failed to load, so it doesn't look empty. */
export function LoadError({ what, onRetry, loading }: LoadErrorProps) {
  return (
    <EmptyState
      icon={<AlertTriangle className="w-6 h-6" />}
      title={`Couldn't load ${what}`}
      description="The request failed. Nothing on your account has changed."
      action={
        <Button
          size="sm"
          variant="secondary"
          disabled={loading}
          onClick={onRetry}
          icon={
            <RotateCcw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          }
        >
          Retry
        </Button>
      }
    />
  );
}

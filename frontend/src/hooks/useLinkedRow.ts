import { useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';

const HIGHLIGHT =
  'bg-accent/[0.07]! shadow-[inset_2px_0_0_var(--color-accent)]';

/** Stable, so React calls it once: when the row first appears. */
function scrollToRow(row: HTMLElement | null) {
  // Not in jsdom.
  row?.scrollIntoView?.({ block: 'center' });
}

/**
 * The table row a link points at, like `/dashboard/certificates?cert=27`
 * from the Overview's attention list. The table starts with that row open
 * and calls `clear` once the user opens or closes a row, so a reload doesn't
 * bring it back.
 */
export function useLinkedRow(param: string) {
  const [searchParams, setSearchParams] = useSearchParams();
  const linkedId = searchParams.get(param);

  const clear = useCallback(() => {
    if (!linkedId) return;
    setSearchParams(
      (params) => {
        params.delete(param);
        return params;
      },
      { replace: true },
    );
  }, [linkedId, param, setSearchParams]);

  /** Props for the row with this id: scroll to it and highlight it. */
  const rowProps = (id: string | number, className: string) =>
    linkedId === String(id)
      ? {
          ref: scrollToRow,
          'aria-current': true as const,
          className: `${className} ${HIGHLIGHT}`,
        }
      : { className };

  return { linkedId, clear, rowProps };
}

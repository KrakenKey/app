import type {
  ComponentPropsWithRef,
  HTMLAttributes,
  ThHTMLAttributes,
  TdHTMLAttributes,
  ReactNode,
} from 'react';

/*
 * Roles are spelled out because browsers drop a table's semantics when CSS
 * gives its parts another `display`, as `stacked` tables do on phones.
 */

interface TableProps extends HTMLAttributes<HTMLTableElement> {
  children: ReactNode;
  /**
   * Show each row as a card below the `sm` breakpoint. Set it on the rows
   * too, and give cells a `label` where the column name is needed there.
   */
  stacked?: boolean;
}

export function Table({
  children,
  className = '',
  stacked = false,
  ...props
}: TableProps) {
  return (
    <div className="relative overflow-x-auto">
      <table
        role="table"
        className={`w-full text-sm [&_tbody>tr:last-child]:border-b-0 ${stacked ? 'max-sm:block max-sm:[&>tbody]:block' : ''} ${className}`}
        {...props}
      >
        {children}
      </table>
    </div>
  );
}

interface TableHeaderProps extends HTMLAttributes<HTMLTableSectionElement> {
  children: ReactNode;
}

/** Table head. Pass `TableHead` cells; they are wrapped in one row. */
export function TableHeader({
  children,
  className = '',
  ...props
}: TableHeaderProps) {
  return (
    <thead
      role="rowgroup"
      className={`border-b border-border-subtle ${className}`}
      {...props}
    >
      <tr role="row">{children}</tr>
    </thead>
  );
}

interface TableRowProps extends ComponentPropsWithRef<'tr'> {
  children: ReactNode;
  /** Two columns below `sm`: what the row is about, and its status. */
  stacked?: boolean;
}

export function TableRow({
  children,
  className = '',
  stacked = false,
  ...props
}: TableRowProps) {
  return (
    <tr
      role="row"
      className={`border-b border-border-subtle hover:bg-white/[0.025] transition-colors duration-100 ${stacked ? 'max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-x-3 max-sm:gap-y-2 max-sm:px-5 max-sm:py-4 max-sm:[&>td]:p-0' : ''} ${className}`}
      {...props}
    >
      {children}
    </tr>
  );
}

interface TableHeadProps extends ThHTMLAttributes<HTMLTableCellElement> {
  children?: ReactNode;
}

export function TableHead({
  children,
  className = '',
  ...props
}: TableHeadProps) {
  return (
    <th
      role="columnheader"
      className={`px-4 py-2.5 text-left text-[11px] font-medium text-text-faint uppercase tracking-[0.06em] whitespace-nowrap ${className}`}
      {...props}
    >
      {children}
    </th>
  );
}

interface TableCellProps extends TdHTMLAttributes<HTMLTableCellElement> {
  children?: ReactNode;
  /** In a stacked row: the column's name, shown before the value on phones. */
  label?: string;
}

export function TableCell({
  children,
  className = '',
  label,
  ...props
}: TableCellProps) {
  return (
    <td
      role="cell"
      className={`px-4 py-3 text-text-secondary align-middle ${label ? 'max-sm:col-span-full max-sm:flex max-sm:items-center max-sm:justify-between max-sm:gap-4 max-sm:text-right' : ''} ${className}`}
      {...props}
    >
      {label && (
        // The column header already names it for screen readers.
        <span
          aria-hidden="true"
          className="shrink-0 text-xs text-text-faint sm:hidden"
        >
          {label}
        </span>
      )}
      {children}
    </td>
  );
}

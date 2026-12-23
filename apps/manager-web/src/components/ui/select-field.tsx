import { useId, type ComponentProps } from 'react';
import { cn } from '../../lib/cn';

/**
 * A native select: keyboard, touch and screen readers work without extra code. The label is
 * always there for screen readers; `hideLabel` only hides it from view.
 */
export function SelectField({
  label,
  hideLabel = false,
  className,
  ...props
}: ComponentProps<'select'> & { label: string; hideLabel?: boolean }) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className={cn('text-sm font-medium', hideLabel && 'sr-only')}>
        {label}
      </label>
      <select
        id={id}
        className={cn(
          'min-h-11 max-w-full rounded-md border border-input bg-background px-3 text-sm',
          className,
        )}
        {...props}
      />
    </div>
  );
}

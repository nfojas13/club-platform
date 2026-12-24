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
  hint,
  error,
  ...props
}: ComponentProps<'select'> & {
  label: string;
  hideLabel?: boolean;
  hint?: string | undefined;
  error?: string | undefined;
}) {
  const id = useId();
  const described = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ');
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className={cn('text-sm font-medium', hideLabel && 'sr-only')}>
        {label}
      </label>
      <select
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={described || undefined}
        className={cn(
          'min-h-11 max-w-full rounded-md border border-input bg-background px-3 text-sm',
          className,
        )}
        {...props}
      />
      {hint && (
        <p id={`${id}-hint`} className="text-sm text-muted-foreground">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="text-sm font-medium">
          {error}
        </p>
      )}
    </div>
  );
}

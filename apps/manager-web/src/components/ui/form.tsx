import { useId, type ComponentProps, type ReactNode } from 'react';

/** A labelled input. Its hint and error are read with it. */
export function TextField({
  label,
  hint,
  error,
  ...props
}: ComponentProps<'input'> & {
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
}) {
  const id = useId();
  const described = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ');
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={described || undefined}
        className="min-h-11 w-full rounded-md border border-input bg-background px-3 text-base"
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

/** A labelled multi-line input, described like `TextField`. */
export function TextArea({
  label,
  error,
  ...props
}: ComponentProps<'textarea'> & { label: string; error?: string | undefined }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <textarea
        id={id}
        rows={4}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        className="w-full rounded-md border border-input bg-background px-3 py-2 text-base"
        {...props}
      />
      {error && (
        <p id={`${id}-error`} className="text-sm font-medium">
          {error}
        </p>
      )}
    </div>
  );
}

export function Checkbox({
  label,
  checked,
  onChange,
  locked = false,
  hint,
  name,
  error,
}: {
  label: string;
  name?: string;
  error?: string | undefined;
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Cannot be changed now. It stays focusable, so the reason in `hint` can be read. */
  locked?: boolean;
  hint?: string | undefined;
}) {
  const id = useId();
  const described = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ');
  return (
    <div>
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-5 shrink-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          checked={checked}
          name={name}
          aria-labelledby={id}
          aria-invalid={error ? true : undefined}
          aria-describedby={described || undefined}
          aria-disabled={locked || undefined}
          onChange={(event) => !locked && onChange(event.target.checked)}
        />
        <span id={id}>{label}</span>
      </label>
      {hint && (
        <p id={`${id}-hint`} className="pb-1 pl-7 text-sm text-muted-foreground">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="pb-1 pl-7 text-sm font-medium">
          {error}
        </p>
      )}
    </div>
  );
}

/** Always in the page, so that what appears in it is announced. */
export function FormError({ children }: { children: ReactNode }) {
  return (
    <div role="alert">
      {children ? (
        <p className="rounded-md bg-warning px-3 py-2 text-sm font-medium text-warning-foreground">
          {children}
        </p>
      ) : null}
    </div>
  );
}

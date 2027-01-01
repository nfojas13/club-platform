import { Dialog } from 'radix-ui';
import { useState, type ReactNode } from 'react';

/** A dialog over the page: focus stays inside, and Escape or a click outside asks to close it. */
export function Modal({
  title,
  description,
  onClose,
  children,
}: {
  title: string;
  /** What is being asked. Read out with the title when the dialog opens. */
  description: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  // `z-20`: over the sticky warnings of a page, which are `z-10`.
  // There is no Dialog.Trigger, so where focus was is remembered here and given back.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-20 bg-black/50" />
        <Dialog.Content
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener?.focus();
          }}
          className="fixed top-1/2 left-1/2 z-20 flex max-h-[90dvh] w-[min(28rem,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-y-auto rounded-md border border-border bg-background p-4"
        >
          <Dialog.Title className="text-lg font-semibold">{title}</Dialog.Title>
          <Dialog.Description asChild>
            <div className="flex flex-col gap-2 break-words">{description}</div>
          </Dialog.Description>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

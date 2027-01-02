// Setup codes of a branch and how a PC image gets one (P2-36, ADR 0023 and 0027). A new code is
// secret and shown once: it is held only in the open dialog's state, never in a query cache, an
// address, storage or a log.
import { useEffect, useRef, useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { FormError } from '../components/ui/form';
import { Modal } from '../components/ui/modal';
import { useT } from '../i18n';
import { hasCode, isForbidden, outcomeUnknown, useCommand, useSession } from '../shared/data';
import { ActionDialog, Section, useProblemText, useTime, type Report } from '../shared/parts';
import { setupCodesKey, useAccept, useBranchMay, useSetupCodes, type SetupCode } from './data';

/** The shape of the setting the client service reads. Not a translated text. */
const SETTINGS_EXAMPLE = '{ "Server": { "SetupCode": "CLUB1:..." } }';

export function SetupCodes({ branchId, report }: { branchId: string; report: Report }) {
  const { t } = useT();
  const codes = useSetupCodes(branchId);
  const time = useTime();
  const [adding, setAdding] = useState(false);
  const [revokingId, setRevokingId] = useState<string>();
  const revoking = codes.data?.find((code) => code.id === revokingId);
  // Live ones first, then the newest.
  const items = [...(codes.data ?? [])].sort(
    (a, b) =>
      Number(Boolean(a.revokedAt)) - Number(Boolean(b.revokedAt)) ||
      b.createdAt.localeCompare(a.createdAt),
  );

  return (
    <Section title={t('hosts:setup.title')}>
      <p className="text-sm">{t('hosts:setup.intro')}</p>
      <Button
        className="self-start"
        onClick={() => {
          report(undefined);
          setAdding(true);
        }}
      >
        {t('hosts:setup.add')}
      </Button>
      {codes.error && <ErrorState error={codes.error} onRetry={() => void codes.refetch()} />}
      {!codes.data ? (
        !codes.error && <LoadingState />
      ) : items.length === 0 ? (
        <EmptyState>{t('hosts:setup.none')}</EmptyState>
      ) : (
        <ul aria-label={t('hosts:setup.title')} className="flex flex-col gap-2">
          {items.map((code) => (
            <li
              key={code.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 text-sm"
            >
              <span className="min-w-0">
                <span className="block font-semibold break-all">
                  {t('hosts:setup.code', { id: code.keyId })}
                </span>
                <span className="block text-muted-foreground">
                  {t('hosts:setup.created', { time: time(code.createdAt) })}
                </span>
                <span className="block">
                  {code.revokedAt
                    ? t('hosts:setup.revokedAt', { time: time(code.revokedAt) })
                    : t('hosts:setup.live')}
                </span>
              </span>
              {!code.revokedAt && (
                <Button
                  variant="outline"
                  aria-label={t('hosts:setup.revokeNamed', { id: code.keyId })}
                  onClick={() => {
                    report(undefined);
                    setRevokingId(code.id);
                  }}
                >
                  {t('hosts:setup.revoke')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <AddPcs
          branchId={branchId}
          refresh={() => void codes.refetch()}
          onClose={() => setAdding(false)}
          report={report}
        />
      )}
      {revoking && (
        <Revoke
          code={revoking}
          reload={async () => !(await codes.refetch()).isError}
          onClose={() => setRevokingId(undefined)}
          report={report}
        />
      )}
    </Section>
  );
}

function Revoke({
  code,
  reload,
  onClose,
  report,
}: {
  code: SetupCode;
  reload: () => Promise<boolean>;
  onClose: () => void;
  report: Report;
}) {
  const { t } = useT();
  const { auth } = useSession();
  const { manageDevices } = useBranchMay(code.branchId);
  const accept = useAccept();
  return (
    <ActionDialog<SetupCode>
      title={t('hosts:setup.revoke')}
      identity={t('hosts:setup.code', { id: code.keyId })}
      body={t('hosts:setup.revokeBody')}
      confirm={t('hosts:setup.revoke')}
      // A setup code has no version: it can only be revoked, and that once.
      version={0}
      reload={async () => ((await reload()) ? 0 : undefined)}
      blocked={
        !manageDevices
          ? t('errors:problem.forbidden')
          : code.revokedAt
            ? t('hosts:setup.revoked')
            : undefined
      }
      send={(_value, _version, idempotencyKey) =>
        auth.client.request('post', '/branches/{branchId}/setup-codes/{setupCodeId}/revoke', {
          path: { branchId: code.branchId, setupCodeId: code.id },
          idempotencyKey,
        })
      }
      onDone={(changed) => {
        onClose();
        report({ text: t('hosts:setup.revoked') });
        if (changed) {
          void accept<SetupCode[]>(setupCodesKey(code.branchId), (old) =>
            old.map((other) => (other.id === changed.id ? changed : other)),
          );
        }
      }}
      onClose={onClose}
      report={report}
    />
  );
}

function AddPcs({
  branchId,
  refresh,
  onClose,
  report,
}: {
  branchId: string;
  /** Reads the list of codes again. */
  refresh: () => void;
  onClose: () => void;
  report: Report;
}) {
  const { t } = useT();
  const { auth } = useSession();
  const problem = useProblemText();
  const { busy, run } = useCommand(auth);
  // The secret. It goes away with this component.
  const [made, setMade] = useState<{ setupCode: string; keyId: string }>();
  const code = made?.setupCode;
  const shown = useRef<HTMLDivElement>(null);
  const [message, setMessage] = useState<string>();
  const [copied, setCopied] = useState<boolean>();

  // The button that was pressed is at the end of the dialog and the code is above it. Focus goes to
  // the code's block, not to "Copy": an Enter still held down must not copy the secret.
  useEffect(() => {
    shown.current?.focus({ preventScroll: true });
    // Not in every test environment.
    shown.current?.scrollIntoView?.({ block: 'start' });
  }, [made]);

  async function create() {
    if (busy || code) return;
    setMessage(undefined);
    // No Idempotency-Key: the answer holds the secret, which must not be stored (ADR 0027).
    const outcome = await run('setup-code', () =>
      auth.client.request('post', '/branches/{branchId}/setup-codes', { path: { branchId } }),
    );
    if (!outcome) return;
    if (outcome.ok) {
      setMade(outcome.value);
      return refresh();
    }
    const { error } = outcome;
    if (isForbidden(error)) {
      report({ text: problem(error), failed: true });
      return onClose();
    }
    setMessage(
      hasCode(error, 'not_ready')
        ? t('hosts:setup.noServerName')
        : outcomeUnknown(error)
          ? t('hosts:setup.unknown')
          : problem(error),
    );
    // A code may have been made, or there are two already.
    refresh();
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const steps = [
    'stepInstall',
    'stepSettings',
    'stepProtect',
    'stepCertificate',
    'stepFastStartup',
    'stepStart',
    'stepTrial',
  ] as const;

  return (
    <Modal
      title={t('hosts:setup.add')}
      description={<p>{t('hosts:setup.intro')}</p>}
      // A stray Escape or click outside must not lose a code that cannot be shown again.
      onClose={() => !busy && !code && onClose()}
    >
      <FormError>{message}</FormError>
      {made && (
        <div
          ref={shown}
          tabIndex={-1}
          role="group"
          aria-labelledby="setup-code-once"
          className="flex flex-col gap-2"
        >
          <p
            id="setup-code-once"
            className="rounded-md bg-warning px-3 py-2 text-sm font-medium text-warning-foreground"
          >
            {t('hosts:setup.once')}
          </p>
          <p className="text-sm font-medium">{t('hosts:setup.codeLabel')}</p>
          <code
            translate="no"
            className="rounded-md border border-border p-3 text-sm break-all select-all"
          >
            {code}
          </code>
          <p className="text-sm break-words">{t('hosts:setup.keyId', { id: made.keyId })}</p>
          <Button
            variant="outline"
            className="self-start"
            onClick={() => void copy(made.setupCode)}
          >
            {t('hosts:setup.copy')}
          </Button>
          <p className="text-sm">{t('hosts:setup.pasteHint')}</p>
          <p role="status" className="text-sm">
            {copied !== undefined && t(copied ? 'hosts:setup.copied' : 'hosts:setup.copyFailed')}
          </p>
        </div>
      )}
      <section aria-label={t('hosts:setup.stepsTitle')} className="flex flex-col gap-2 text-sm">
        <h3 className="font-semibold">{t('hosts:setup.stepsTitle')}</h3>
        <ol className="flex list-decimal flex-col gap-2 pl-5">
          {steps.map((step) => (
            <li key={step}>
              {t(`hosts:setup.${step}`)}
              {step === 'stepSettings' && (
                <code className="mt-1 block break-all">{SETTINGS_EXAMPLE}</code>
              )}
            </li>
          ))}
        </ol>
        <p>{t('hosts:setup.readable')}</p>
      </section>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" aria-disabled={busy} onClick={() => !busy && onClose()}>
          {t(code ? 'hosts:setup.done' : 'close')}
        </Button>
        {!code && (
          <Button aria-disabled={busy} onClick={() => void create()}>
            {busy ? t('saving') : t('hosts:setup.create')}
          </Button>
        )}
      </div>
    </Modal>
  );
}

// Server data and commands of the operator screens.
import { ApiError, NetworkError, SignedOutError } from '@club/api-client';
import { can, type components } from '@club/ui-shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/context';
import type { AuthStore } from '../auth/store';
import { useT } from '../i18n';
import { useOperator } from '../operator/context';

export type Operator = components['schemas']['Operator'];
export type PermissionSet = components['schemas']['PermissionSet'];
export type Branch = components['schemas']['Branch'];

export const OPERATORS_KEY = ['operators'];
export const detailKey = (id: string) => ['operators', 'detail', id];

/** The pages of these screens exist only with a real session (see app/SessionRoute). */
export function useSession() {
  const auth = useAuth();
  const state = useOperator();
  if (!auth || state.status !== 'signed-in') throw new Error('needs a signed-in operator');
  const me = state.operator;
  return { auth, me, canManage: can(me.permissions, 'operators.manage', 'organization') };
}

/** Every page of a short list. */
export async function allPages<T>(
  load: (query: {
    limit: number;
    cursor?: string;
  }) => Promise<{ items: T[]; page: { nextCursor?: string } }>,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const answer = await load({ limit: 200, ...(cursor === undefined ? {} : { cursor }) });
    items.push(...answer.items);
    cursor = answer.page.nextCursor;
  } while (cursor !== undefined);
  return items;
}

export const SETS_KEY = ['permissionSets'];

export const BRANCHES_KEY = ['branches'];

export const listBranches = (auth: AuthStore) =>
  allPages<Branch>((query) => auth.client.request('get', '/branches', { query }));

export function usePermissionSets() {
  const { auth } = useSession();
  return useQuery({
    queryKey: SETS_KEY,
    queryFn: () =>
      allPages<PermissionSet>((query) => auth.client.request('get', '/permission-sets', { query })),
  });
}

/** Without `branches.view` only the branches of the operator's own profile are known. */
export function useBranches() {
  const { auth, me } = useSession();
  const mayList = can(me.permissions, 'branches.view', 'any-branch');
  const query = useQuery({
    queryKey: BRANCHES_KEY,
    enabled: mayList,
    queryFn: () => listBranches(auth),
  });
  return mayList
    ? query
    : { data: me.branches, error: null, isError: false, refetch: () => Promise.resolve() };
}

export type Failure = { readonly error: unknown };
export type Outcome<T> =
  { readonly ok: true; readonly value: T } | ({ readonly ok: false } & Failure);

/**
 * One change at a time, however often the button is pressed. Not a react-query mutation: that would
 * keep the request, which may hold a temporary password, in its cache.
 *
 * `signature` describes the request. Sending the same one again repeats its idempotency key.
 */
export function useCommand(auth: AuthStore) {
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const last = useRef<{ signature: string; key: string }>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);

  /** Undefined: nothing to show, because it was a second press or the operator has changed. */
  async function run<T>(
    signature: string,
    send: (idempotencyKey: string) => Promise<T>,
  ): Promise<Outcome<T> | undefined> {
    if (sending.current) return undefined;
    sending.current = true;
    setBusy(true);
    if (last.current?.signature !== signature) {
      last.current = { signature, key: auth.client.newIdempotencyKey() };
    }
    const { generation } = auth.getSnapshot();
    let outcome: Outcome<T>;
    try {
      outcome = { ok: true, value: await send(last.current.key) };
      last.current = undefined;
    } catch (error) {
      if (error instanceof SignedOutError) return undefined;
      outcome = { ok: false, error };
    } finally {
      sending.current = false;
      setBusy(false);
    }
    if (auth.getSnapshot().generation !== generation || !mounted.current) return undefined;
    // The operator may do less than the screen assumes: ask who they are now.
    if (!outcome.ok && isForbidden(outcome.error)) void auth.check();
    return outcome;
  }

  return { busy, run };
}

export const hasCode = (error: unknown, code: string) =>
  error instanceof ApiError && error.code === code;

export const isForbidden = (error: unknown) => error instanceof ApiError && error.status === 403;

/** Codes the server sends for these routes that have no shared string. */
const OWN_CODES = {
  operator_already_disabled: 'operators:alreadyDisabled',
  operator_not_disabled: 'operators:notDisabled',
  operation_in_progress: 'operators:busy',
  idempotency_request_in_progress: 'operators:busy',
  branch_already_archived: 'organization:alreadyArchived',
} as const;

/** The server may have made the change although no good answer came back. */
export const outcomeUnknown = (error: unknown) =>
  error instanceof NetworkError || (error instanceof ApiError && error.status >= 500);

/** `repeatable`: the request has an idempotency key, so pressing again is safe. */
export function problemText(
  t: ReturnType<typeof useT>['t'],
  error: unknown,
  failureText: (error: unknown) => string,
  repeatable = false,
): string {
  if (outcomeUnknown(error)) {
    return t(repeatable ? 'operators:retrySafe' : 'operators:outcomeUnknown');
  }
  if (error instanceof ApiError) {
    if (error.status === 429) {
      const seconds = error.retryAfterSeconds;
      return seconds === undefined
        ? t('operators:tooMany')
        : t('operators:tooManySeconds', { seconds });
    }
    const code = error.code as string;
    if (Object.hasOwn(OWN_CODES, code)) return t(OWN_CODES[code as keyof typeof OWN_CODES]);
  }
  return failureText(error);
}

/** The server's own field errors, by the form's names. */
export function serverFields(error: unknown): Partial<Record<string, string>> {
  if (hasCode(error, 'username_taken')) return { username: 'username_taken' };
  if (!(error instanceof ApiError)) return {};
  return Object.fromEntries(
    (error.problem?.errors ?? []).map((entry) => [entry.pointer.slice(1), entry.code]),
  );
}

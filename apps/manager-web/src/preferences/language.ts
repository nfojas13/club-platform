import { resolveLanguage, type Language } from '@club/ui-shared';
import type { OperatorState } from '../operator/context';

/** The operator's own choice, else the organization's default, else the device. */
export function preferredLanguage(chosen: string | undefined, state: OperatorState): Language {
  const organization =
    state.status === 'signed-in' ? state.operator.organization.defaultLocale : undefined;
  return resolveLanguage(chosen ?? organization ?? navigator.language);
}

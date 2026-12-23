import type { components } from '@club/ui-shared';
import { createContext, useContext } from 'react';

export type CurrentOperator = components['schemas']['CurrentOperator'];

/** Who is using the app. P1-25 fills this from the real session. */
export type OperatorState =
  | { readonly status: 'loading' }
  | { readonly status: 'signed-out' }
  | { readonly status: 'error'; readonly error: unknown; readonly retry: () => void }
  | {
      readonly status: 'signed-in';
      readonly operator: CurrentOperator;
      /** Development only: made-up data, and the shell says so. */
      readonly sample?: boolean;
    };

const OperatorContext = createContext<OperatorState>({ status: 'signed-out' });

export const OperatorProvider = OperatorContext.Provider;
export const useOperator = () => useContext(OperatorContext);

import { createContext, useContext, useSyncExternalStore } from 'react';
import type { AuthSnapshot, AuthStore } from './store';

/** Absent when the app shows a fixed operator: tests of the shell and the sample profile. */
const AuthContext = createContext<AuthStore | undefined>(undefined);

export const AuthProvider = AuthContext.Provider;
export const useAuth = () => useContext(AuthContext);

export const useAuthSnapshot = (store: AuthStore): AuthSnapshot =>
  useSyncExternalStore(store.subscribe, store.getSnapshot);

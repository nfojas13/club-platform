// The only things this app keeps in browser storage. Never a token and nothing personal.
export type PreferenceKey = 'club.theme' | 'club.language' | 'club.branch';

// Storage can be switched off or full; the app then forgets the choice after a reload.
export function readPreference(key: PreferenceKey): string | undefined {
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

export function writePreference(key: PreferenceKey, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Kept in memory only.
  }
}

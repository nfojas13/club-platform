// Every text colour has a contrast of at least 4.5 to 1 on both backgrounds of its scheme.
const light = {
  background: '#f8fafc',
  surface: '#ffffff',
  text: '#0f172a',
  muted: '#475569',
  border: '#cbd5e1',
  accent: '#1d4ed8',
  warning: '#92400e',
};

export type Colors = typeof light;

const dark: Colors = {
  background: '#0f172a',
  surface: '#1e293b',
  text: '#f1f5f9',
  muted: '#cbd5e1',
  border: '#475569',
  accent: '#93c5fd',
  warning: '#fcd34d',
};

export const colorsFor = (scheme: string | null | undefined): Colors =>
  scheme === 'dark' ? dark : light;

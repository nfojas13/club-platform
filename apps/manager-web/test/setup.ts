import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

afterEach(() => {
  cleanup();
  if (typeof document === 'undefined') return;
  localStorage.clear();
  document.documentElement.className = '';
});

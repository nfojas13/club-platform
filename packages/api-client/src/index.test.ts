import { expect, it } from 'vitest';
import { PACKAGE_NAME } from './index.js';

it('exports its placeholder', () => {
  expect(PACKAGE_NAME).toBe('@club/api-client');
});

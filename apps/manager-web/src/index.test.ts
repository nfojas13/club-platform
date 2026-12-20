import { expect, it } from 'vitest';
import { linkedPackages } from './index.js';

it('resolves the packages it may depend on', () => {
  expect(linkedPackages).toEqual(['@club/api-client', '@club/ui-shared']);
});

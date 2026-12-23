// Development only. Imported behind __SAMPLE_PROFILE__, and a build that contains it fails.
import { PERMISSION_KEYS } from '@club/ui-shared';
import type { OperatorState } from '../operator/context';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const sampleOperator: OperatorState = {
  status: 'signed-in',
  sample: true,
  operator: {
    id: id(1),
    username: 'sample-operator-dev-only',
    displayName: 'Sample Owner',
    mustChangePassword: false,
    sessionId: id(2),
    organization: {
      name: 'Sample Club',
      currency: 'PHP',
      timeZone: 'Asia/Manila',
      defaultLocale: 'en-PH',
    },
    branches: [
      { id: id(3), code: 'MNL', name: 'Sample Manila', status: 'active', version: 1 },
      { id: id(4), code: 'CEB', name: 'Sample Cebu', status: 'active', version: 1 },
    ],
    permissions: PERMISSION_KEYS.map((permission) => ({ permission, allBranches: true })),
  },
};

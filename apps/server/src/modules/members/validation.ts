import { z } from 'zod';
import {
  displayName,
  entityId,
  reason,
  temporaryPassword,
  username,
  version,
} from '../operators/index.js';

export { listOperatorsQuery as listMembersQuery } from '../operators/index.js';

export const createMemberBody = z.strictObject({
  username,
  displayName,
  temporaryPassword,
  consent: z.literal(true),
  homeBranchId: entityId,
});
export const updateMemberBody = z.strictObject({ version, displayName });
export const resetMemberPasswordBody = z.strictObject({ version, temporaryPassword });
export const changeMemberStatusBody = z.strictObject({ version, reason });

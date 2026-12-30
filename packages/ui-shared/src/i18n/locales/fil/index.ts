import type { Resources } from '../../index.js';
import { auth } from './auth.js';
import { common } from './common.js';
import { errors } from './errors.js';
import { format } from './format.js';
import { hosts } from './hosts.js';
import { members } from './members.js';
import { operators } from './operators.js';
import { organization } from './organization.js';
import { permissionSets } from './permissionSets.js';
import { serverStatus } from './serverStatus.js';
import { shell } from './shell.js';
import { tabs } from './tabs.js';

export const fil: Resources = {
  auth,
  common,
  errors,
  format,
  hosts,
  members,
  operators,
  organization,
  permissionSets,
  serverStatus,
  shell,
  tabs,
};

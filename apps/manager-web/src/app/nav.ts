import type { ScreenId } from '@club/ui-shared';
import { Building2, House, KeyRound, Store, Users, type LucideIcon } from 'lucide-react';

export interface NavEntry {
  screen: ScreenId;
  path: string;
  label: `shell:${ScreenId}`;
  icon: LucideIcon;
}

export const NAV: readonly NavEntry[] = [
  { screen: 'home', path: '/', label: 'shell:home', icon: House },
  { screen: 'operators', path: '/operators', label: 'shell:operators', icon: Users },
  {
    screen: 'permissionSets',
    path: '/permission-sets',
    label: 'shell:permissionSets',
    icon: KeyRound,
  },
  { screen: 'organization', path: '/organization', label: 'shell:organization', icon: Building2 },
  { screen: 'branches', path: '/branches', label: 'shell:branches', icon: Store },
];

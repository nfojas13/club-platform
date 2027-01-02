import { can } from '@club/ui-shared';
import type { ReactNode } from 'react';
import { NavLink } from 'react-router';
import { NoPermissionState } from '../components/states';
import { useT } from '../i18n';
import { cn } from '../lib/cn';
import { Page } from '../pages/pages';
import { usePreferences } from '../preferences/context';
import { useSession } from '../shared/data';

const SECTIONS = [
  { to: '/pcs', label: 'hosts:seats' },
  { to: '/pcs/map', label: 'hosts:map.title' },
  { to: '/pcs/devices', label: 'hosts:pcs' },
  { to: '/pcs/groups', label: 'hosts:groups' },
  { to: '/pcs/settings', label: 'hosts:settings' },
] as const;

/** The frame of the seat screens: they show the branch chosen in the header. */
export function HostsPage({
  title,
  wide = false,
  children,
}: {
  title?: string | undefined;
  /** For the map, which needs the whole width. */
  wide?: boolean;
  children: (branchId: string) => ReactNode;
}) {
  const { t } = useT();
  const { me } = useSession();
  const { branch } = usePreferences();
  const allowed = branch && can(me.permissions, 'hosts.view', { branchId: branch.id });
  return (
    <Page title={title ?? t('hosts:title')}>
      <div className={cn('mt-2 flex flex-col gap-4', !wide && 'max-w-3xl')}>
        {branch && (
          <p className="text-sm break-words text-muted-foreground">
            {t('hosts:branch', { name: branch.name })}
          </p>
        )}
        <nav aria-label={t('hosts:sections')} className="flex flex-wrap gap-2">
          {SECTIONS.map(({ to, label }) => (
            <NavLink
              key={to}
              to={to}
              end
              className={({ isActive }) =>
                cn(
                  'inline-flex min-h-11 items-center rounded-md border border-input px-3 text-sm font-medium',
                  isActive ? 'bg-primary text-primary-foreground' : 'hover:bg-muted',
                )
              }
            >
              {t(label)}
            </NavLink>
          ))}
        </nav>
        {allowed ? (
          // Another branch gets fresh forms.
          <div key={branch.id} className="flex flex-col gap-4">
            {children(branch.id)}
          </div>
        ) : (
          <NoPermissionState />
        )}
      </div>
    </Page>
  );
}

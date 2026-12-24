import { canOpenScreen } from '@club/ui-shared';
import { Menu, X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router';
import { AccountControls, SignOutButton } from '../auth/AccountControls';
import { ChangePasswordForm } from '../auth/ChangePasswordForm';
import { useAuth } from '../auth/context';
import { LoginForm } from '../auth/LoginForm';
import { ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { cn } from '../lib/cn';
import { useOnline } from '../lib/useOnline';
import { useOperator } from '../operator/context';
import { BranchSwitcher, DisplaySettings } from './controls';
import { NAV } from './nav';
import { useT } from '../i18n';

function NavList({ onNavigate }: { onNavigate?: () => void }) {
  const { t } = useT();
  const state = useOperator();
  const grants = state.status === 'signed-in' ? state.operator.permissions : undefined;
  return (
    <nav aria-label={t('shell:navigation')}>
      <ul className="flex flex-col gap-1">
        {NAV.filter((entry) => canOpenScreen(grants, entry.screen)).map((entry) => (
          <li key={entry.screen}>
            <NavLink
              to={entry.path}
              end={entry.path === '/'}
              onClick={onNavigate}
              className={({ isActive }) =>
                cn(
                  'flex min-h-11 items-center gap-3 rounded-md px-3 text-sm font-medium hover:bg-muted',
                  isActive && 'bg-primary text-primary-foreground hover:bg-primary',
                )
              }
            >
              <entry.icon aria-hidden="true" className="size-5 shrink-0" />
              {t(entry.label)}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** The menu on phones: a dialog, so focus stays inside and Escape closes it. */
function MenuDrawer() {
  const { t } = useT();
  const auth = useAuth();
  const [open, setOpen] = useState(false);
  // Set when the menu closes for a reason that makes its button the wrong place for focus.
  const focusContent = useRef(false);

  // From md up the sidebar replaces the menu and its button is hidden, so an open menu is closed.
  useEffect(() => {
    if (!open) return;
    // Tailwind's md. jsdom has no matchMedia.
    const wide = window.matchMedia?.('(min-width: 48rem)');
    const closeIfWide = () => {
      if (!wide?.matches) return;
      focusContent.current = true;
      setOpen(false);
    };
    wide?.addEventListener('change', closeIfWide);
    return () => wide?.removeEventListener('change', closeIfWide);
  }, [open]);

  const choose = () => {
    focusContent.current = true;
    setOpen(false);
  };

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <Button variant="ghost" className="px-0 md:hidden" aria-label={t('shell:openMenu')}>
          <Menu aria-hidden="true" />
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/50" />
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            // The dialog would return focus to the button. After choosing a screen the content is
            // where to go on, and after widening the button is hidden.
            if (!focusContent.current) return;
            focusContent.current = false;
            event.preventDefault();
            document.getElementById('content')?.focus();
          }}
          className="fixed inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col gap-4 overflow-y-auto border-r border-border bg-background p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <Dialog.Title className="text-lg font-semibold">{t('shell:appName')}</Dialog.Title>
            <Dialog.Close asChild>
              <Button variant="ghost" className="px-0" aria-label={t('shell:closeMenu')}>
                <X aria-hidden="true" />
              </Button>
            </Dialog.Close>
          </div>
          <NavList onNavigate={choose} />
          {auth && (
            <div className="flex flex-col gap-2 border-t border-border pt-4">
              <AccountControls auth={auth} onNavigate={choose} />
            </div>
          )}
          <div
            role="group"
            aria-label={t('shell:settings')}
            className="flex flex-col gap-3 border-t border-border pt-4"
          >
            <DisplaySettings />
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** The frame before the app can be used: loading, sign-in and the forced password change. */
function SignedOutFrame({ children }: { children: ReactNode }) {
  const { t } = useT();
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border p-3">
        <p className="font-semibold">{t('shell:appName')}</p>
        <div className="flex flex-wrap gap-2">
          <DisplaySettings hideLabels />
        </div>
      </header>
      <main id="content" tabIndex={-1} className="mx-auto w-full max-w-md p-4">
        {children}
      </main>
    </div>
  );
}

function OfflineBanner() {
  const { t } = useT();
  const online = useOnline();
  // The live region stays in the page, so screen readers announce the change.
  return (
    <div role="status">
      {!online && (
        <p className="bg-warning px-4 py-2 text-sm font-medium text-warning-foreground">
          {t('offline')}
        </p>
      )}
    </div>
  );
}

export function AppShell() {
  const { t } = useT();
  const state = useOperator();
  const auth = useAuth();
  const { pathname } = useLocation();
  const main = useRef<HTMLElement>(null);
  const shownPath = useRef(pathname);

  // After moving to another screen, keyboard and screen reader users start at its content.
  useEffect(() => {
    if (shownPath.current === pathname) return;
    shownPath.current = pathname;
    main.current?.focus();
  }, [pathname]);

  const usable = state.status === 'signed-in' && !state.operator.mustChangePassword;
  // Signing in removed the form that had focus: start at the content.
  useEffect(() => {
    if (usable && auth?.takeFocusRequest()) main.current?.focus();
  }, [usable, auth]);

  if (state.status === 'signed-in' && state.operator.mustChangePassword && auth) {
    return (
      <>
        <OfflineBanner />
        <SignedOutFrame>
          <div className="flex flex-col gap-4 py-6">
            <h1 className="text-xl font-semibold">{t('auth:changePassword')}</h1>
            <p>{t('auth:mustChangePassword')}</p>
            <ChangePasswordForm auth={auth} />
            <SignOutButton auth={auth} />
          </div>
        </SignedOutFrame>
      </>
    );
  }

  if (state.status !== 'signed-in') {
    return (
      <>
        <OfflineBanner />
        <SignedOutFrame>
          {state.status === 'loading' && <LoadingState />}
          {state.status === 'error' && <ErrorState error={state.error} onRetry={state.retry} />}
          {state.status === 'signed-out' &&
            (auth ? (
              <div className="flex flex-col gap-4 py-6">
                <h1 className="text-xl font-semibold">{t('auth:signIn')}</h1>
                <LoginForm auth={auth} />
              </div>
            ) : (
              <div className="py-12 text-center">
                <h1 className="text-xl font-semibold">{t('shell:signedOutTitle')}</h1>
                <p className="mt-2 text-muted-foreground">{t('shell:signedOutBody')}</p>
              </div>
            ))}
        </SignedOutFrame>
      </>
    );
  }

  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#content"
        className="sr-only focus:not-sr-only focus:bg-background focus:p-3 focus:underline"
      >
        {t('shell:skipToContent')}
      </a>
      <header className="border-b border-border">
        {state.sample && (
          <p className="bg-warning px-4 py-1 text-sm text-warning-foreground">
            {t('shell:sampleProfile')}
          </p>
        )}
        <OfflineBanner />
        <div className="flex flex-wrap items-center gap-2 p-2 md:gap-4 md:px-4">
          <MenuDrawer />
          <p className="hidden font-semibold sm:block">{t('shell:appName')}</p>
          <div className="ml-auto flex min-w-0 items-center gap-2">
            <BranchSwitcher />
            <div className="hidden gap-2 md:flex">
              <DisplaySettings hideLabels />
              {auth && <AccountControls auth={auth} />}
            </div>
          </div>
        </div>
      </header>
      <div className="flex flex-1">
        <div className="hidden w-52 shrink-0 border-r border-border p-3 md:block lg:w-64">
          <NavList />
        </div>
        <main ref={main} id="content" tabIndex={-1} className="min-w-0 flex-1 p-4 lg:p-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

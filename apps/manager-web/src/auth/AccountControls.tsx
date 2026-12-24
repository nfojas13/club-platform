import { UserRound } from 'lucide-react';
import { Link } from 'react-router';
import { Button } from '../components/ui/button';
import { useT } from '../i18n';
import { useAuthSnapshot } from './context';
import type { AuthStore } from './store';

export function SignOutButton({ auth, onPress }: { auth: AuthStore; onPress?: () => void }) {
  const { t } = useT();
  const { signingOut } = useAuthSnapshot(auth);
  return (
    <Button
      variant="outline"
      aria-disabled={signingOut}
      onClick={() => {
        // The store ignores a second press while the first is under way.
        onPress?.();
        void auth.logout();
      }}
    >
      {t(signingOut ? 'auth:signingOut' : 'auth:signOut')}
    </Button>
  );
}

export function AccountControls({
  auth,
  onNavigate,
}: {
  auth: AuthStore;
  /** Closes the phone menu, which would otherwise hide what happens next. */
  onNavigate?: () => void;
}) {
  const { t } = useT();
  return (
    <>
      <Link
        to="/account"
        onClick={onNavigate}
        className="inline-flex min-h-11 items-center gap-2 rounded-md px-3 text-sm font-medium hover:bg-muted"
      >
        <UserRound aria-hidden="true" className="size-5 shrink-0" />
        {t('auth:account')}
      </Link>
      <SignOutButton auth={auth} onPress={onNavigate} />
    </>
  );
}

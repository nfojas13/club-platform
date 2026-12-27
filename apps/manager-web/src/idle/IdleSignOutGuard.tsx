import { useEffect, useRef, useState } from 'react';
import type { AuthStore } from '../auth/store';
import { Button } from '../components/ui/button';
import { Modal } from '../components/ui/modal';
import { useT } from '../i18n';
import { createIdleController } from './controller';
import { watchInput } from './watchInput';

/**
 * Mounted while somebody is signed in: reports their input, and warns before the server ends the
 * session for being idle. Give it a new key for every new session.
 */
export function IdleSignOutGuard({
  auth,
  sessionId,
  checkEveryMs,
}: {
  auth: AuthStore;
  sessionId: string;
  checkEveryMs: number;
}) {
  const { t } = useT();
  const [seconds, setSeconds] = useState<number>();
  const stay = useRef<() => void>(() => undefined);

  useEffect(() => {
    const idle = createIdleController({
      client: auth.client,
      sessionId,
      onWarning: setSeconds,
      onExpired: () => void auth.endIdle(sessionId),
    });
    stay.current = () => void idle.signal(true);
    auth.idleDue = idle.due;
    idle.start();
    void idle.read();
    const stopWatching = watchInput(() => void idle.signal());
    // After sleep, a lost connection or time in the background, the countdown may be out of date.
    const check = () => {
      if (document.visibilityState === 'visible') void idle.read();
    };
    const timer = setInterval(check, checkEveryMs);
    window.addEventListener('focus', check);
    window.addEventListener('online', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', check);
      window.removeEventListener('online', check);
      document.removeEventListener('visibilitychange', check);
      stopWatching();
      idle.stop();
      if (auth.idleDue === idle.due) auth.idleDue = undefined;
      setSeconds(undefined);
    };
  }, [auth, sessionId, checkEveryMs]);

  if (seconds === undefined) return null;
  return (
    <Modal
      title={t('auth:stillThereTitle')}
      description={<p>{t('auth:stillThereBody', { seconds })}</p>}
      onClose={() => stay.current()}
    >
      <Button onClick={() => stay.current()}>{t('auth:stillThereStay')}</Button>
    </Modal>
  );
}

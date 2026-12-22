import type { ManagedSession } from './types';

export const isRunning = (session: Pick<ManagedSession, 'state' | 'loginState'>) =>
  session.state !== 'stopped' && session.state !== 'error' || session.loginState === 'checking';

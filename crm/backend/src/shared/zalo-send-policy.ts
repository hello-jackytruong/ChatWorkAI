import { AsyncLocalStorage } from 'node:async_hooks';

const singleAttempt = new AsyncLocalStorage<boolean>();
export function withSendPolicy<T>(managed: boolean, send: () => Promise<T>): Promise<T> {
  return managed ? singleAttempt.run(true, send) : send();
}

export const sendAttempts = () => (singleAttempt.getStore() ? 1 : 3);

import { Client, type ClientConfig } from 'pg';

const ATTEMPTS = 5;

/**
 * True only for the failure that Windows produces on its own side: the local port it picked for a
 * new connection still has a TIME_WAIT entry for the same server, so the connection is never sent.
 */
export function isLocalPortClash(err: unknown): boolean {
  const e = err as { code?: unknown; syscall?: unknown } | null | undefined;
  return e?.code === 'EADDRINUSE' && e.syscall === 'connect';
}

/**
 * Runs `open` again when it failed with a local port clash, and on no other error. Nothing reached
 * the server in that case, so trying again cannot repeat or hide anything. Each retry is printed.
 */
export async function retryLocalPortClash<T>(open: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await open();
    } catch (err) {
      if (attempt >= ATTEMPTS || !isLocalPortClash(err)) throw err;
      console.warn(`local port clash (EADDRINUSE) on connect, attempt ${attempt}: trying again`);
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

/** A connected client. A client cannot connect twice, so every attempt makes a new one. */
export function connectClient(config: ClientConfig): Promise<Client> {
  return retryLocalPortClash(async () => {
    const client = new Client(config);
    await client.connect();
    return client;
  });
}

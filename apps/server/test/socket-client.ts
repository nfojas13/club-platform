import { MANAGER_SOCKET_PATH } from '@club/contracts';
import { WebSocket } from 'ws';

export interface Message {
  readonly type: string;
  readonly id: string;
  readonly branchId?: string;
  readonly data: Record<string, unknown>;
}

/** A test client of the manager socket: keeps what arrives and how the socket was closed. */
export class SocketClient {
  readonly messages: Message[] = [];
  readonly closed: Promise<number>;
  #read = 0;
  #wake: (() => void)[] = [];

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (data) => {
      this.messages.push(JSON.parse((data as Buffer).toString('utf8')) as Message);
      this.#wake.splice(0).forEach((wake) => wake());
    });
    this.closed = new Promise((resolve) => socket.once('close', (code) => resolve(code)));
  }

  static open(port: number, headers: Record<string, string> = {}): Promise<SocketClient> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${MANAGER_SOCKET_PATH}`, { headers });
    const client = new SocketClient(socket);
    return new Promise((resolve, reject) => {
      socket.once('open', () => resolve(client));
      socket.once('error', reject);
    });
  }

  /** The HTTP status of a refused upgrade. */
  static refusal(port: number, path: string, headers: Record<string, string> = {}) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    return new Promise<number | 'opened'>((resolve) => {
      socket.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        socket.terminate();
      });
      socket.once('open', () => {
        resolve('opened');
        socket.terminate();
      });
      socket.on('error', () => undefined);
    });
  }

  send(message: unknown): void {
    this.socket.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  /** The next message not yet taken. */
  async next(timeoutMs = 5_000): Promise<Message> {
    const until = Date.now() + timeoutMs;
    while (this.messages.length <= this.#read) {
      const left = until - Date.now();
      if (left <= 0) throw new Error('no message arrived');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.#wake.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.messages[this.#read++] as Message;
  }

  authenticate(accessToken: string): Promise<Message> {
    this.send({ type: 'authenticate', accessToken });
    return this.next();
  }

  subscribe(requestId: string, topics: string[]): Promise<Message> {
    this.send({ type: 'subscribe', requestId, topics });
    return this.next();
  }
}

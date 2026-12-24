// Read side of the local protocol of Philips Air+ devices: sync, then observe the status.
import { randomBytes, randomInt } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';

import { CoapCode, CoapMessage, CoapOption, CoapType, decodeMessage, encodeMessage } from './coap.js';
import { decrypt } from './encryption.js';

export type DeviceStatus = Record<string, unknown>;

export interface ClientOptions {
  port?: number;
  // How often to ask again while the device has not answered the sync
  syncRetryMs?: number;
  syncAttempts?: number;
}

export class PhilipsCoapClient {
  private socket: Socket | undefined;
  private messageId = randomInt(0x10000);
  private readonly handlers = new Map<string, (message: CoapMessage) => void>();
  private onError: (error: Error) => void = () => {};

  constructor(private readonly host: string, private readonly options: ClientOptions = {}) {}

  /** Open the socket and sync with the device. Returns the key the device expects commands to count from. */
  async connect(): Promise<string> {
    const socket = createSocket('udp4');
    this.socket = socket;
    socket.on('message', (data) => this.receive(data));
    socket.on('error', (error) => this.onError(error));
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.connect(this.options.port ?? 5683, this.host, () => {
        socket.off('error', reject);
        resolve();
      });
    });
    return this.sync();
  }

  /**
   * Call onStatus with the current state and again each time the device reports a change. The first state
   * can take minutes from an idle device. Problems are passed to onError; neither callback ends the observation.
   */
  observeStatus(onStatus: (status: DeviceStatus) => void, onError: (error: Error) => void) {
    this.onError = onError;
    this.request(CoapCode.GET, '/sys/dev/status', { observe: true }, (message) => {
      try {
        onStatus(JSON.parse(decrypt(message.payload.toString())).state.reported);
      } catch (error) {
        onError(error as Error);
      }
    });
  }

  close() {
    this.handlers.clear();
    this.socket?.close();
    this.socket = undefined;
  }

  private sync(): Promise<string> {
    const attempts = this.options.syncAttempts ?? 5;
    const challenge = Buffer.from(randomBytes(4).toString('hex').toUpperCase());

    return new Promise((resolve, reject) => {
      let sent = 0;
      let timer: NodeJS.Timeout | undefined;
      let token = '';
      const finish = () => {
        clearTimeout(timer);
        this.handlers.delete(token);
      };
      const attempt = () => {
        if (sent++ >= attempts) {
          finish();
          reject(new Error(`No answer to sync from ${this.host} after ${attempts} attempts`));
          return;
        }
        this.handlers.delete(token);
        token = this.request(CoapCode.POST, '/sys/dev/sync', { payload: challenge }, (message) => {
          finish();
          resolve(message.payload.toString());
        });
        timer = setTimeout(attempt, this.options.syncRetryMs ?? 3000);
      };
      attempt();
    });
  }

  private request(code: number, path: string, extra: { observe?: boolean; payload?: Buffer },
    handler: (message: CoapMessage) => void): string {
    const token = randomBytes(4);
    const options = path.split('/').filter(Boolean).map((part) => ({ number: CoapOption.URI_PATH as number, value: Buffer.from(part) }));
    if (extra.observe) {
      // Observe = 0 ("register") is encoded as an empty value
      options.push({ number: CoapOption.OBSERVE, value: Buffer.alloc(0) });
    }
    this.handlers.set(token.toString('hex'), handler);
    this.send({ type: CoapType.NON, code, messageId: this.nextMessageId(), token, options, payload: extra.payload ?? Buffer.alloc(0) });
    return token.toString('hex');
  }

  private receive(data: Buffer) {
    const message = decodeMessage(data);
    if (!message || message.code === CoapCode.EMPTY) {
      return;
    }
    const handler = this.handlers.get(message.token.toString('hex'));
    if (message.type === CoapType.CON) {
      // Acknowledge what we asked for, and reset anything else so the device stops sending it
      this.send({
        type: handler ? CoapType.ACK : CoapType.RST, code: CoapCode.EMPTY, messageId: message.messageId,
        token: Buffer.alloc(0), options: [], payload: Buffer.alloc(0),
      });
    }
    handler?.(message);
  }

  private send(message: CoapMessage) {
    this.socket?.send(encodeMessage(message), (error) => {
      if (error) {
        this.onError(error);
      }
    });
  }

  private nextMessageId(): number {
    this.messageId = (this.messageId + 1) & 0xffff;
    return this.messageId;
  }
}

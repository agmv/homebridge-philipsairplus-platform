// The local protocol of Philips Air+ devices: sync, observe the status and send commands.
import { randomBytes, randomInt } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';

import { CoapCode, CoapMessage, CoapOption, CoapType, decodeMessage, encodeMessage } from './coap.js';
import { decrypt, encrypt, nextKey } from './encryption.js';

export type DeviceStatus = Record<string, unknown>;

export interface ClientOptions {
  port?: number;
  // How often to ask again while the device has not answered the sync
  syncRetryMs?: number;
  syncAttempts?: number;
  // How long to wait for the answer to a command before sending it again, and how often to try
  commandTimeoutMs?: number;
  commandAttempts?: number;
}

export type CommandValues = Record<string, string | number | boolean>;

export class PhilipsCoapClient {
  private socket: Socket | undefined;
  private messageId = randomInt(0x10000);
  private readonly handlers = new Map<string, (message: CoapMessage) => void>();
  private onError: (error: Error) => void = () => {};
  private onStatus: ((status: DeviceStatus) => void) | undefined;
  private observeToken = '';
  // Set by close(), after which nothing opens the connection again
  private closed = false;
  // Counts up with each command; the device gives the starting value when syncing
  private key = '';
  // Commands go one at a time, so each uses the key after the one before
  private commands: Promise<unknown> = Promise.resolve();

  constructor(private readonly host: string, private readonly options: ClientOptions = {}) {}

  /** Open the socket and sync with the device. Returns the key the device expects commands to count from. */
  async connect(): Promise<string> {
    this.closed = false;
    this.disconnect();
    const socket = createSocket('udp4');
    this.socket = socket;
    socket.on('message', (data) => this.receive(data));
    socket.on('error', (error) => this.onError(error));
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.connect(this.options.port ?? 5683, this.host, () => {
          socket.off('error', reject);
          resolve();
        });
      });
      const key = await this.sync();
      this.register();
      return key;
    } catch (error) {
      if (this.socket === socket) {
        this.disconnect();
      }
      throw error;
    }
  }

  /**
   * Open a new connection and observe again. A device that restarted has forgotten who was observing it, and it
   * only reports to the latest one to ask. Waits for commands already on their way.
   */
  reconnect(): Promise<void> {
    return this.queue(async () => {
      if (!this.closed) {
        await this.connect();
      }
    });
  }

  /** The device's id, name and model. It answers this at once, unlike a first status. */
  async getInfo(): Promise<Record<string, string>> {
    for (let attempt = 1; attempt <= (this.options.commandAttempts ?? 5); attempt++) {
      const reply = await this.exchange(CoapCode.GET, '/sys/dev/info');
      if (reply !== undefined) {
        return JSON.parse(reply);
      }
    }
    throw new Error(`No answer to the info request from ${this.host}`);
  }

  /**
   * Set one or more values, for example { D03102: 1 }. Resolves when the device confirms. A command that is
   * refused or not answered is sent again after a new sync; setting a value twice does no harm.
   */
  setValues(values: CommandValues): Promise<void> {
    return this.queue(() => this.command(values));
  }

  /**
   * Call onStatus each time the device reports its state, over this connection and any later one. A new
   * connection may get nothing until something changes. Problems are passed to onError.
   */
  observeStatus(onStatus: (status: DeviceStatus) => void, onError: (error: Error) => void) {
    this.onStatus = onStatus;
    this.onError = onError;
    this.register();
  }

  private queue(task: () => Promise<void>): Promise<void> {
    const result = this.commands.then(task);
    this.commands = result.catch(() => {});
    return result;
  }

  private register() {
    const onStatus = this.onStatus;
    if (!this.socket || !onStatus) {
      return;
    }
    this.handlers.delete(this.observeToken);
    this.observeToken = this.request(CoapCode.GET, '/sys/dev/status', { observe: true }, (message) => {
      try {
        onStatus(JSON.parse(decrypt(message.payload.toString())).state.reported);
      } catch (error) {
        this.onError(error as Error);
      }
    });
  }

  private async command(values: CommandValues) {
    const attempts = this.options.commandAttempts ?? 5;
    const payload = JSON.stringify({ state: { desired: { CommandType: 'app', DeviceId: '', EnduserId: '', ...values } } });
    for (let attempt = 1; ; attempt++) {
      if (this.closed) {
        throw new Error('Not connected');
      }
      if (!this.socket) {
        await this.connect();
      }
      this.key = nextKey(this.key);
      if (await this.control(encrypt(payload, this.key))) {
        return;
      }
      if (attempt >= attempts) {
        throw new Error(`${this.host} did not accept the command after ${attempts} attempts`);
      }
      await this.sync();
    }
  }

  /** Send an encrypted command once. False if the device refuses it or does not answer in time. */
  private async control(encrypted: string): Promise<boolean> {
    const reply = await this.exchange(CoapCode.POST, '/sys/dev/control', Buffer.from(encrypted));
    try {
      return reply !== undefined && JSON.parse(reply).status === 'success';
    } catch {
      return false;
    }
  }

  /** One request and its answer, or undefined if none arrives in time */
  private exchange(code: number, path: string, payload?: Buffer): Promise<string | undefined> {
    return new Promise((resolve) => {
      let token = '';
      const timer = setTimeout(() => {
        this.handlers.delete(token);
        resolve(undefined);
      }, this.options.commandTimeoutMs ?? 3000);
      token = this.request(code, path, { payload }, (message) => {
        clearTimeout(timer);
        this.handlers.delete(token);
        resolve(message.payload.toString());
      });
    });
  }

  close() {
    this.closed = true;
    this.disconnect();
  }

  private disconnect() {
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
          this.key = message.payload.toString();
          resolve(this.key);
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

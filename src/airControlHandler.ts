import { IPv4Address, PlatformAccessory } from 'homebridge';

import { PhilipsAirPlusPlatform } from './platform.js';


import { CommandValues, DeviceStatus, PhilipsCoapClient } from './protocol/client.js';

interface QueuedCommand {
  values: CommandValues;
  // Parameters this command sets (e.g. "D03102"), used to replace a waiting command with a newer one
  key: string;
  // What this command sets, for logs (e.g. "D03102=1")
  label: string;
  queuedAt: number;
  waiters: Array<{ resolve: () => void; reject: (error: Error) => void }>;
}

export abstract class AirControlHandler {
  // Delay before trying to connect again after a failure (doubles up to the max)
  private static readonly RETRY_MIN_DELAY_MS = 5_000;
  private static readonly RETRY_MAX_DELAY_MS = 60_000;
  // A command that takes at least this long is logged as a warning
  private static readonly SLOW_COMMAND_SECONDS = 5;
  // A device reports a change within a second. If nothing arrives within this time, it is not reporting to us
  // any more (it restarted, or something else asked for its status), so observe again.
  private static readonly NO_REPLY_MS = 5_000;
  // That can also happen without any command, so observe again after this long without a status
  private static readonly QUIET_MS = 5 * 60_000;

  manufacturer: string = 'Philips';
  serialNumber: string = '0000';
  ipAddress: IPv4Address;
  port: number;
  displayName: string = '';
  private readonly client: PhilipsCoapClient;
  private shutdown: boolean = false;
  private retryDelayMs: number = AirControlHandler.RETRY_MIN_DELAY_MS;
  private connectedAt: number = 0;
  private firstDataLogged: boolean = false;
  private lastDataAt: number = 0;
  private replyTimer: NodeJS.Timeout | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  // The last status the device sent, to tell whether a command changes anything
  private lastStatus: DeviceStatus = {};
  // Commands for a device run one at a time (see sendCommand)
  private commandQueue: QueuedCommand[] = [];
  private runningCommand: QueuedCommand | undefined;

  constructor(
        public readonly platform: PhilipsAirPlusPlatform,
        public readonly accessory: PlatformAccessory,
  ) {
    this.ipAddress = accessory.context.device.ip_address;
    this.port = accessory.context.device.port || 5683;
    this.serialNumber = accessory.context.device.serialNumber || '0000';
    this.displayName = accessory.context.device.name;
    // Kept short enough for HomeKit: a command fails after about 10 seconds without an answer
    this.client = new PhilipsCoapClient(this.ipAddress,
      { port: this.port, syncRetryMs: 1500, syncAttempts: 2, commandTimeoutMs: 2000, commandAttempts: 3 });

    this.platform.api.on('shutdown', () => {
      this.stop();
    });
  }

  abstract onPollData(data: string) : Promise<void>;

  /** Connect to the device and follow its status */
  startObserving() {
    this.platform.log.info('Connecting to the device', this.accessory.displayName);
    this.client.observeStatus(
      (status) => this.receiveStatus(status),
      (error) => this.platform.log.warn('Problem with the device connection:', error.message, this.accessory.displayName),
    );
    void this.refresh();
  }

  stop() {
    this.shutdown = true;
    clearTimeout(this.replyTimer);
    clearTimeout(this.refreshTimer);
    this.client.close();
  }

  private receiveStatus(status: DeviceStatus) {
    this.lastStatus = status;
    this.lastDataAt = Date.now();
    clearTimeout(this.replyTimer);
    this.replyTimer = undefined;
    this.refreshAfter(AirControlHandler.QUIET_MS);
    if (!this.firstDataLogged) {
      this.firstDataLogged = true;
      const seconds = ((Date.now() - this.connectedAt) / 1000).toFixed(1);
      this.platform.log.info(`First status received after ${seconds}s`, this.accessory.displayName);
    }
    void this.onPollData(JSON.stringify(status));
  }

  private refreshAfter(delay: number) {
    clearTimeout(this.refreshTimer);
    if (!this.shutdown) {
      this.refreshTimer = setTimeout(() => void this.refresh(), delay);
    }
  }

  /** Connect again and ask for the status */
  private async refresh() {
    clearTimeout(this.refreshTimer);
    this.connectedAt ||= Date.now();
    try {
      await this.client.reconnect();
      if (this.retryDelayMs > AirControlHandler.RETRY_MIN_DELAY_MS) {
        this.platform.log.info('Connected to the device again', this.accessory.displayName);
      }
      this.retryDelayMs = AirControlHandler.RETRY_MIN_DELAY_MS;
      this.refreshAfter(AirControlHandler.QUIET_MS);
    } catch (error) {
      // Warn once, then keep quiet while the device stays unreachable
      (this.retryDelayMs === AirControlHandler.RETRY_MIN_DELAY_MS ? this.platform.log.warn : this.platform.log.debug)
        .call(this.platform.log, `Cannot reach the device, will keep trying: ${(error as Error).message}`,
          this.accessory.displayName);
      this.refreshAfter(this.retryDelayMs);
      this.retryDelayMs = Math.min(this.retryDelayMs * 2, AirControlHandler.RETRY_MAX_DELAY_MS);
    }
  }

  /**
   * Send a command to the device. Commands for one device run one at a time, because the device
   * is slow to answer and several at once only add to the delay. While a command is waiting:
   * - a newer command that sets the same parameter replaces it (the older caller gets the result
   *   of the newer one), so tapping a switch repeatedly sends one command, not one per tap;
   * - an identical command to the one running shares its result.
   */
  sendCommand(values: CommandValues) {
    const key = Object.keys(values).sort().join(',');
    const label = Object.entries(values).map(([name, value]) => `${name}=${value}`).join(' ');
    this.platform.log.debug(`CMD: ${label}`, this.accessory.displayName);

    return new Promise<void>((resolve, reject) => {
      const waiter = { resolve, reject };
      if (this.runningCommand && this.runningCommand.label === label) {
        // This is now the latest wish, so a waiting command for the same setting must not run after it
        // (on, off, on while the first "on" is running has to end on)
        const index = this.commandQueue.findIndex((c) => c.key === key);
        if (index >= 0) {
          const [dropped] = this.commandQueue.splice(index, 1);
          this.runningCommand.waiters.push(...dropped.waiters);
          this.platform.log.debug(`Dropping waiting command ${dropped.label}, ${label} is already running`, this.accessory.displayName);
        }
        this.runningCommand.waiters.push(waiter);
        return;
      }
      const waiters = [waiter];
      const index = this.commandQueue.findIndex((c) => c.key === key);
      if (index >= 0) {
        const [replaced] = this.commandQueue.splice(index, 1);
        waiters.unshift(...replaced.waiters);
        this.platform.log.debug(`Replacing waiting command ${replaced.label} with ${label}`, this.accessory.displayName);
      }
      this.commandQueue.push({ values, key, label, queuedAt: Date.now(), waiters });
      this.runNextCommand();
    });
  }

  private runNextCommand() {
    if (this.runningCommand) {
      return;
    }
    const cmd = this.commandQueue.shift();
    if (!cmd) {
      return;
    }
    this.runningCommand = cmd;
    const startedAt = Date.now();
    const changesState = this.changesState(cmd.values);
    const waited = (startedAt - cmd.queuedAt) / 1000;
    const queued = waited >= 1 ? ` (waited ${waited.toFixed(1)}s in the queue)` : '';
    const took = () => ((Date.now() - startedAt) / 1000).toFixed(1);
    this.client.setValues(cmd.values).then(() => {
      // Quiet unless Homebridge runs in debug mode, or the device was slow to answer
      (Number(took()) >= AirControlHandler.SLOW_COMMAND_SECONDS ? this.platform.log.warn : this.platform.log.debug)
        .call(this.platform.log, `Command ${cmd.label} done after ${took()}s${queued}`, this.accessory.displayName);
      cmd.waiters.forEach((w) => w.resolve());
      if (changesState) {
        this.expectStatusSince(startedAt);
      }
    }, (error: Error) => {
      this.platform.log.error(`Command ${cmd.label} failed after ${took()}s${queued}: ${error.message}`,
        this.accessory.displayName);
      cmd.waiters.forEach((w) => w.reject(error));
    }).finally(() => {
      this.runningCommand = undefined;
      this.runNextCommand();
    });
  }

  /**
   * A device only reports a change, so silence after setting what it already has is normal
   */
  private changesState(values: CommandValues) {
    return Object.entries(values).some(([key, value]) => {
      const current = this.lastStatus[key];
      // Backlight and oscillation are reported with other numbers than the ones sent; only on or off compares
      if (current !== undefined && (key === 'D03105' || key === 'D0320F')) {
        return (Number(current) !== 0) !== (Number(value) !== 0);
      }
      return current === undefined || Number(current) !== Number(value);
    });
  }

  /**
   * After a command, the device should send its new state. Observe again if it stays silent.
   */
  private expectStatusSince(time: number) {
    if (this.shutdown || this.replyTimer || this.lastDataAt >= time) {
      return;
    }
    this.replyTimer = setTimeout(() => {
      this.replyTimer = undefined;
      this.platform.log.info(`No status ${AirControlHandler.NO_REPLY_MS / 1000}s after a command, reconnecting`,
        this.accessory.displayName);
      void this.refresh();
    }, AirControlHandler.NO_REPLY_MS);
  }

}

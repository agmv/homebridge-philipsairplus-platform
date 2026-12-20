import { ChildProcess, execFile, spawn } from 'node:child_process';
import { IPv4Address, PlatformAccessory } from 'homebridge';

import { PhilipsAirPlusPlatform } from './platform.js';
import path from 'path';
import { fileURLToPath } from 'url';


interface QueuedCommand {
  args: string[];
  timeoutInSec?: number;
  // Parameters this command sets (e.g. "D03102"), used to replace a waiting command with a newer one
  key?: string;
  // What this command sets, for logs (e.g. "D03102=1")
  label: string;
  queuedAt: number;
  waiters: Array<{ resolve: () => void; reject: (error: Error) => void }>;
}

export abstract class AirControlHandler {
  // Delay before restarting the poll process after it exits unexpectedly (doubles up to the max)
  private static readonly RESTART_MIN_DELAY_MS = 5_000;
  private static readonly RESTART_MAX_DELAY_MS = 60_000;
  // A command that takes at least this long is logged as a warning
  private static readonly SLOW_COMMAND_SECONDS = 5;

  manufacturer: string = 'Philips';
  serialNumber: string = '0000';
  ipAddress: IPv4Address;
  port: number;
  debug: boolean = false;
  displayName: string = '';
  args: Array<string>;
  private airControl: ChildProcess | undefined;
  private shutdown: boolean = false;
  private dataBuffer: string = '';
  private restartTimer: NodeJS.Timeout | undefined;
  private restartDelayMs: number = AirControlHandler.RESTART_MIN_DELAY_MS;
  private pollStartedAt: number = 0;
  private firstDataLogged: boolean = false;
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
    this.debug = accessory.context.device.debug || false;
    this.displayName = accessory.context.device.name;
    const __filename = fileURLToPath(import.meta.url); // get the resolved path to the file
    const __dirname = path.dirname(__filename); // get the name of the directory
  
    this.args = [
      'python3',
      '-u',
      `${path.resolve(__dirname, '../')}/lib/pyaircontrol.py`,
      '-H',
      this.ipAddress,
      '-P',
      this.port.toString(),
      this.debug ? '-D' : '',
    ].filter((cmd) => cmd);   
    
    this.platform.api.on('shutdown', () => {
      this.kill(true);
    });
  }

  abstract onPollData(data: string) : Promise<void>;
  abstract onCmdData(data: string) : Promise<void>;

  async onStdErrData(error: string) {
    error = error.toString().replace(/\n$/, '');
    this.platform.log.warn('onStdErrData():', error, this.accessory.displayName);
  }

  async onError(error: Error) {
    this.platform.log.error('onError():', error.message, error.stack, this.accessory.displayName);    
  }

  /**
   * Send a command to the device. Commands for one device run one at a time, because the device
   * is slow to answer and several at once only add to the delay. While a command is waiting:
   * - a newer command that sets the same parameter replaces it (the older caller gets the result
   *   of the newer one), so tapping a switch repeatedly sends one command, not one per tap;
   * - an identical command to the one running shares its result.
   */
  sendCommand(args: unknown[], timeoutInSec?: number) {
    this.platform.log.debug(`CMD: ${args.join(' ')}`, this.accessory.displayName);
    const strArgs = args.map(String);
    const setIndex = strArgs.indexOf('set');
    const assignments = setIndex >= 0 ? strArgs.slice(setIndex + 1).filter((a) => /^\w+=/.test(a)) : [];
    const key = assignments.length ? assignments.map((a) => a.split('=')[0]).sort().join(',') : undefined;
    const label = assignments.length ? assignments.join(' ') : 'command';

    return new Promise<void>((resolve, reject) => {
      const waiter = { resolve, reject };
      if (this.runningCommand && this.runningCommand.args.join('\0') === strArgs.join('\0')) {
        this.runningCommand.waiters.push(waiter);
        return;
      }
      const waiters = [waiter];
      if (key) {
        const index = this.commandQueue.findIndex((c) => c.key === key);
        if (index >= 0) {
          const [replaced] = this.commandQueue.splice(index, 1);
          waiters.unshift(...replaced.waiters);
          this.platform.log.debug(`Replacing waiting command ${replaced.label} with ${label}`, this.accessory.displayName);
        }
      }
      this.commandQueue.push({ args: strArgs, timeoutInSec, key, label, queuedAt: Date.now(), waiters });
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
    const waited = (startedAt - cmd.queuedAt) / 1000;
    const [command, ...commandArgs] = cmd.args;
    // execFile does not use a shell, so config values cannot be interpreted as shell syntax
    execFile(command, commandArgs, (cmd.timeoutInSec) ? { timeout: cmd.timeoutInSec * 1000 } : {}, (err, stdout, stderr) => {
      const took = ((Date.now() - startedAt) / 1000).toFixed(1);
      const queued = waited >= 1 ? ` (waited ${waited.toFixed(1)}s in the queue)` : '';
      this.runningCommand = undefined;
      if (err) {
        this.platform.log.error('CMD error:', stderr.toString(), this.accessory.displayName);
        this.platform.log.error(`Command ${cmd.label} failed after ${took}s${queued}`, this.accessory.displayName);
        cmd.waiters.forEach((w) => w.reject(err));
      } else {
        // Quiet unless Homebridge runs in debug mode, or the device was slow to answer
        const slow = Number(took) >= AirControlHandler.SLOW_COMMAND_SECONDS;
        (slow ? this.platform.log.warn : this.platform.log.debug)
          .call(this.platform.log, `Command ${cmd.label} done after ${took}s${queued}`, this.accessory.displayName);
        if (stdout) {
          this.platform.log.debug('CMD response:', stdout.toString(), this.accessory.displayName);
          this.onCmdData(stdout);
        }
        cmd.waiters.forEach((w) => w.resolve());
      }
      this.runNextCommand();
    });
  }

  longPoll() {
    const args = [...this.args];
    args.push('status-observe', '-J');

    this.platform.log.info('Starting poll:', this.accessory.displayName);
    this.pollStartedAt = Date.now();
    this.firstDataLogged = false;
    this.platform.log.debug('Poll command:', args.join(' '), this.accessory.displayName);

    this.airControl = spawn(args.shift() as string, args, { stdio: ['ignore','pipe','pipe'] });

    if (this.airControl) {

      this.airControl.stdout?.on('data', (data: Buffer) => {
        // The process is alive and talking to the device again, so reset the restart back-off
        this.restartDelayMs = AirControlHandler.RESTART_MIN_DELAY_MS;
        this.dataBuffer += data.toString();

        // Process complete lines (each line should be a complete JSON object)
        let newlineIndex: number;
        while ((newlineIndex = this.dataBuffer.indexOf('\n')) !== -1) {
          const line = this.dataBuffer.substring(0, newlineIndex).trim();
          this.dataBuffer = this.dataBuffer.substring(newlineIndex + 1);

          if (line) {
            if (!this.firstDataLogged) {
              this.firstDataLogged = true;
              const seconds = ((Date.now() - this.pollStartedAt) / 1000).toFixed(1);
              this.platform.log.info(`First status received after ${seconds}s`, this.accessory.displayName);
            }
            this.onPollData(line);
          }
        }
      });

      this.airControl.stderr?.on('data', this.onStdErrData.bind(this));

      // 'close' fires once the process has exited and its stdio streams are closed
      this.airControl.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        this.airControl = undefined;
        this.dataBuffer = '';
        if (this.shutdown) {
          this.platform.log.debug('airControl process killed (expected)', this.accessory.displayName);
        } else {
          this.platform.log.error(`airControl process exited unexpectedly (code: ${code}, signal: ${signal})`, this.accessory.displayName);
          this.scheduleRestart();
        }
      });

      this.airControl.on('error', (error: Error) => {
        this.onError(error);
        // A spawn failure (e.g. python3 not found) may not be followed by 'close'
        if (!this.shutdown) {
          this.scheduleRestart();
        }
      });

    } else {
      this.platform.log.error('Failed to spawn process', this.accessory.displayName);
    }
  }


  /**
   * Restart the poll process after a back-off delay. Safe to call more than once; only one restart is pending at a time.
   */
  private scheduleRestart() {
    if (this.shutdown || this.restartTimer) {
      return;
    }
    const delay = this.restartDelayMs;
    this.restartDelayMs = Math.min(delay * 2, AirControlHandler.RESTART_MAX_DELAY_MS);
    this.platform.log.warn(`Restarting poll in ${delay / 1000}s`, this.accessory.displayName);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (!this.shutdown) {
        this.longPoll();
      }
    }, delay);
  }

  kill(shutdown: boolean) {
    this.shutdown = shutdown || false;

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }

    if (this.airControl) {
      this.platform.log.debug('Killing airControl process', this.accessory.displayName);
      this.airControl.kill();
      this.airControl = undefined;
      this.dataBuffer = '';
    }
  }
  
}
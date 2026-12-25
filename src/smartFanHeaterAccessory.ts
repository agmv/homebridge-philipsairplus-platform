import { PlatformAccessory, Service, type CharacteristicValue } from 'homebridge';

import { PhilipsAirPlusPlatform } from './platform.js';
import { AirControlHandler } from './airControlHandler.js';
import { DeviceModel, Mode, SmartFanHeater, MAX_TIMER_HOURS, timerValue, SWING_CONFIG } from './types/SmartFanHeater.js';

/**
 * Platform Accessory
 * An instance of this class is created for each accessory your platform registers
 * Each accessory may expose multiple services of different service types.
 */
const REPEAT_WINDOW_MS = 2_000;

export class SmartFanHeaterAccessory extends AirControlHandler {
  // The name of each extra control, and what was written over names a moment ago
  private static readonly NAMES_QUIET_MS = 2_000;
  private readonly defaultNames = new Map<Service, string>();
  private readonly writtenNames = new Map<Service, string>();
  private namesTimeout?: NodeJS.Timeout;
  private readonly lastWrites = new Map<string, { value: number; at: number }>();
  private thermostatService: Service | undefined;
  private swingService: Service | undefined;
  private lightService: Service | undefined;
  private beepService: Service | undefined;
  private autoPlusAIService: Service | undefined;
  // One switch per duration chosen in the settings, keyed by its hours
  private timerServices = new Map<number, Service>();
  private obj?: SmartFanHeater = undefined;

  // Turning the heater on clears its timer, about a second after it reports being on. A timer chosen before
  // that, or in the same automation, is sent again once the heater has settled
  private static readonly PENDING_TIMER_MS = 60 * 1000;
  private static readonly STARTUP_MS = 10 * 1000;
  private static readonly SETTLE_MS = 3 * 1000;
  private pendingTimer?: { hours: number; until: number };
  private settleTimeout?: NodeJS.Timeout;
  private poweredOnAt = 0;

  // The last status is kept in the accessory context (Homebridge's cache) so it survives restarts.
  // Writing the cache file is throttled; it is also written on shutdown.
  private static readonly SAVE_INTERVAL_MS = 5 * 60 * 1000;
  private lastSavedAt = 0;

  // Configuration options
  private enableBacklight: boolean;
  private enableBeep: boolean;
  private enableOscillation: boolean;
  private enableAutoPlus: boolean;
  private timerHours: number[];
  private deviceModelOverride?: DeviceModel;

  constructor(
    public readonly platform: PhilipsAirPlusPlatform,
    public readonly accessory: PlatformAccessory,
  ) {
    super(platform, accessory);

    // Read configuration options
    const device = accessory.context.device;
    this.enableBacklight = device.enableBacklight ?? true;
    this.enableBeep = device.enableBeep ?? true;
    this.enableOscillation = device.enableOscillation ?? true;
    this.enableAutoPlus = device.enableAutoPlus ?? true;
    // Typed in the settings as "1, 2"; a list written by hand in config.json works too
    const chosen = String(device.timerHours ?? '').split(/[\s,;]+/).filter(Boolean).map(Number);
    const valid = (hours: number) => Number.isInteger(hours) && hours >= 1 && hours <= MAX_TIMER_HOURS;
    if (!chosen.every(valid)) {
      this.platform.log.warn(`timerHours "${device.timerHours}": only whole hours from 1 to ${MAX_TIMER_HOURS} are used`,
        accessory.displayName);
    }
    this.timerHours = [...new Set(chosen.filter(valid))].sort((x, y) => x - y);
    // "auto" means auto-detect, so we don't set an override
    this.deviceModelOverride = (device.model && device.model !== 'auto') ? device.model as DeviceModel : undefined;

    // Auto-disable features not supported by CX3120
    if (this.deviceModelOverride === DeviceModel.CX3120) {
      this.enableBacklight = false;
      // Beep is supported on CX3120
    }

    this.initAccessory();
  }

  handleError(error: unknown, message?: string) {
    if (typeof error === 'string') {
      this.platform.log.error('handleError():', message!, error, this.accessory.displayName);
    } else if (error instanceof Error) {
      this.platform.log.error('handleError():', message!,(error as Error).message, (error as Error).stack, this.accessory.displayName);
    } else {
      this.platform.log.error('handleError(): Error with unknown type.', JSON.stringify(error), this.accessory.displayName);
    }
  }

  /**
   * Without a ConfiguredName the Home app calls every extra service "Switch". A name given in the app is kept.
   * The app itself also writes numbered generic names, in its own language, over ours a few seconds after
   * pairing; restoreNames() puts ours back
   */
  private nameService(service: Service, name: string) {
    service.addOptionalCharacteristic(this.platform.Characteristic.ConfiguredName);
    const characteristic = service.getCharacteristic(this.platform.Characteristic.ConfiguredName);
    if (!String(characteristic.value ?? '').trim()) {
      service.setCharacteristic(this.platform.Characteristic.ConfiguredName, name);
    }
    this.defaultNames.set(service, name);
    characteristic.onSet((value) => this.nameWritten(service, String(value)));
  }

  /** Wait for the app to finish writing names before looking at them together */
  private nameWritten(service: Service, name: string) {
    this.writtenNames.set(service, name);
    clearTimeout(this.namesTimeout);
    this.namesTimeout = setTimeout(() => {
      this.restoreNames(this.writtenNames);
      this.writtenNames.clear();
    }, SmartFanHeaterAccessory.NAMES_QUIET_MS);
  }

  /**
   * Put our names back over generated ones. Three or more controls named alike but for a number ("Switch",
   * "Switch 2", "Switch 3", in any language) were not named by a person, who renames one control at a time.
   * The light is the only one of its kind, so its name goes back with them
   */
  private restoreNames(names: Map<Service, string>) {
    const family = (name: string) => name.replace(/\s*\d+$/, '').trim().toLowerCase();
    const changed = [...names].filter(([service, name]) => name !== this.defaultNames.get(service));
    const counts = new Map<string, number>();
    changed.forEach(([, name]) => counts.set(family(name), (counts.get(family(name)) ?? 0) + 1));
    const generated = (name: string) => (counts.get(family(name)) ?? 0) >= 3;
    if (!changed.some(([, name]) => generated(name))) {
      return;
    }
    const restore = changed.filter(([service, name]) => generated(name) || service === this.lightService);
    for (const [service] of restore) {
      service.updateCharacteristic(this.platform.Characteristic.ConfiguredName, this.defaultNames.get(service)!);
    }
    this.platform.log.info(`Restored ${restore.length} control names replaced by generic ones`, this.accessory.displayName);
    this.platform.api.updatePlatformAccessories([this.accessory]);
  }

  /** The same check for names saved before, when the plugin was not running to see them written */
  private restoreSavedNames() {
    this.restoreNames(new Map([...this.defaultNames.keys()].map((service) =>
      [service, String(service.getCharacteristic(this.platform.Characteristic.ConfiguredName).value ?? '').trim()])));
  }

  /**
   * The Home app repeats the same write many times while a control is dragged. A write equal to the
   * previous one for that control is ignored while the repeats keep coming. The window is short on
   * purpose: the state we hold can be out of date, so a later command must always reach the device.
   */
  private isRepeatedWrite(control: string, value: CharacteristicValue): boolean {
    const now = Date.now();
    const last = this.lastWrites.get(control);
    this.lastWrites.set(control, { value: Number(value), at: now });
    return last?.value === Number(value) && now - last.at < REPEAT_WINDOW_MS;
  }

  initAccessory() {
    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, this.manufacturer)
      .setCharacteristic(this.platform.Characteristic.SerialNumber, this.serialNumber)
      .setCharacteristic(this.platform.Characteristic.FirmwareRevision, '')
      .setCharacteristic(this.platform.Characteristic.Model, 'Philips Air+ Smart Fan Heater');
    
    // Thermostat
    this.thermostatService = this.accessory.getService(this.platform.Service.Thermostat) || 
      this.accessory.addService(this.platform.Service.Thermostat, this.displayName );
    
    this.thermostatService.setCharacteristic(this.platform.Characteristic.CurrentHeatingCoolingState, 
      this.platform.Characteristic.CurrentHeatingCoolingState.OFF);
    this.thermostatService.getCharacteristic(this.platform.Characteristic.CurrentHeatingCoolingState)
      .onSet(this.setCurrentHeatingCoolingState.bind(this));

    this.thermostatService.setCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState, 
      this.platform.Characteristic.TargetHeatingCoolingState.OFF);
    this.thermostatService.getCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState)
      .onSet(this.setTargetHeatingCoolingState.bind(this));    
    
    this.thermostatService.setCharacteristic(this.platform.Characteristic.CurrentTemperature, 0);
    
    this.thermostatService.setCharacteristic(this.platform.Characteristic.TargetTemperature, 20);
    this.thermostatService.getCharacteristic(this.platform.Characteristic.TargetTemperature)
      .setProps({ minStep: 1 })
      .onSet(this.setTargetTemperature.bind(this));
    
    this.thermostatService.setCharacteristic(this.platform.Characteristic.TemperatureDisplayUnits,
      this.platform.Characteristic.TemperatureDisplayUnits.CELSIUS);
    
    this.thermostatService.getCharacteristic(this.platform.Characteristic.TemperatureDisplayUnits)
      .onSet(this.setTemperatureUnits.bind(this));

    this.thermostatService.setCharacteristic(this.platform.Characteristic.Name, this.displayName);
      
    // Swing/Oscillation switch
    // Remove old service if exists with old name
    const oldSwingService = this.accessory.getService('Swing');
    if (oldSwingService) {
      this.accessory.removeService(oldSwingService);
    }
    if (this.enableOscillation) {
      this.swingService = this.accessory.getService('Oscillation') ||
        this.accessory.addService(this.platform.Service.Switch, 'Oscillation', 'SWING');

      this.nameService(this.swingService, 'Oscillation');
      this.swingService.setCharacteristic(this.platform.Characteristic.On, false);
      this.swingService.getCharacteristic(this.platform.Characteristic.On)
        .onSet(this.setSwingMode.bind(this));
    } else {
      const existingSwingService = this.accessory.getService('Oscillation');
      if (existingSwingService) {
        this.platform.log.info('Removing Oscillation service (disabled in config)', this.accessory.displayName);
        this.accessory.removeService(existingSwingService);
      }
    }

    // Backlight (optional - not available on all models like CX3120)
    if (this.enableBacklight) {
      this.lightService = this.accessory.getService('Backlight') ||
        this.accessory.addService(this.platform.Service.Lightbulb, 'Backlight', 'BACKLIGHT');

      this.nameService(this.lightService, 'Backlight');
      this.lightService.setCharacteristic(this.platform.Characteristic.On, false);
      this.lightService.getCharacteristic(this.platform.Characteristic.On)
        .onSet(this.setLight.bind(this));
    } else {
      // Remove the service if it exists but is disabled
      const existingService = this.accessory.getService('Backlight');
      if (existingService) {
        this.platform.log.info('Removing Backlight service (disabled in config)', this.accessory.displayName);
        this.accessory.removeService(existingService);
      }
    }


    // Beep switch (optional - not available on all models like CX3120)
    if (this.enableBeep) {
      this.beepService = this.accessory.getService('Beep') ||
        this.accessory.addService(this.platform.Service.Switch, 'Beep', 'BEEP');

      this.nameService(this.beepService, 'Beep');
      this.beepService.setCharacteristic(this.platform.Characteristic.On, false);
      this.beepService.getCharacteristic(this.platform.Characteristic.On)
        .onSet(this.setBeep.bind(this));
    } else {
      // Remove the service if it exists but is disabled
      const existingBeepService = this.accessory.getService('Beep');
      if (existingBeepService) {
        this.platform.log.info('Removing Beep service (disabled or not supported)', this.accessory.displayName);
        this.accessory.removeService(existingBeepService);
      }
    }

    // Auto+ AI switch
    // Remove old service if exists with old name
    // ('Auto+' is also invalid for HAP: a name must end with a letter or number)
    for (const oldName of ['Auto Plus AI', 'Auto+']) {
      const oldAutoPlusService = this.accessory.getService(oldName);
      if (oldAutoPlusService) {
        this.accessory.removeService(oldAutoPlusService);
      }
    }
    if (this.enableAutoPlus) {
      this.autoPlusAIService = this.accessory.getService('Auto Plus') ||
        this.accessory.addService(this.platform.Service.Switch, 'Auto Plus', 'AUTO_PLUS_AI');

      this.nameService(this.autoPlusAIService, 'Auto Plus');
      this.autoPlusAIService.setCharacteristic(this.platform.Characteristic.On, false);
      this.autoPlusAIService.getCharacteristic(this.platform.Characteristic.On)
        .onSet(this.setAutoPlusAI.bind(this));
    } else {
      const existingAutoPlusService = this.accessory.getService('Auto Plus');
      if (existingAutoPlusService) {
        this.platform.log.info('Removing Auto Plus service (disabled in config)', this.accessory.displayName);
        this.accessory.removeService(existingAutoPlusService);
      }
    }

    // Sleep timer. HomeKit has no timer for a thermostat, so there is a switch for each chosen duration
    for (const service of [...this.accessory.services]) {
      if (service.subtype?.startsWith('TIMER') && !this.timerHours.some((hours) => service.subtype === `TIMER_${hours}`)) {
        this.platform.log.info(`Removing ${service.displayName} service (not chosen in config)`, this.accessory.displayName);
        this.accessory.removeService(service);
      }
    }
    for (const hours of this.timerHours) {
      const name = `Timer ${hours}h`;
      let service = this.accessory.getServiceById(this.platform.Service.Switch, `TIMER_${hours}`);
      if (!service) {
        service = this.accessory.addService(this.platform.Service.Switch, name, `TIMER_${hours}`);
      }
      this.nameService(service, name);
      service.getCharacteristic(this.platform.Characteristic.On)
        .onSet((value) => this.setTimerSwitch(hours, value));
      this.timerServices.set(hours, service);
    }

    this.restoreSavedNames();
    this.restoreLastStatus();
    this.platform.api.on('shutdown', () => {
      clearTimeout(this.settleTimeout);
      clearTimeout(this.namesTimeout);
      if (this.accessory.context.lastStatus) {
        this.saveStatus();
      }
    });

    this.startObserving();
  
  }

  /**
   * Show the last known state right away. A device can take minutes to send its first status after
   * Homebridge starts, and until then HomeKit would only show default values.
   */
  private async restoreLastStatus() {
    const { lastStatus, lastStatusAt } = this.accessory.context;
    if (typeof lastStatus !== 'string') {
      return;
    }
    try {
      JSON.parse(lastStatus);
    } catch {
      this.platform.log.warn('Ignoring unreadable saved state', this.accessory.displayName);
      delete this.accessory.context.lastStatus;
      delete this.accessory.context.lastStatusAt;
      return;
    }
    const age = typeof lastStatusAt === 'number' ? ` (saved ${Math.round((Date.now() - lastStatusAt) / 60000)} min ago)` : '';
    this.platform.log.info(`Restoring last known state${age}; waiting for the device to report...`, this.accessory.displayName);
    await this.onPollData(lastStatus, true);
  }

  private rememberStatus(data: string) {
    this.accessory.context.lastStatus = data;
    this.accessory.context.lastStatusAt = Date.now();
    if (Date.now() - this.lastSavedAt >= SmartFanHeaterAccessory.SAVE_INTERVAL_MS) {
      this.saveStatus();
    }
  }

  private saveStatus() {
    this.lastSavedAt = Date.now();
    this.platform.api.updatePlatformAccessories([this.accessory]);
  }  

  /**
   * Handle "SET" requests from HomeKit
   * These are sent when the user changes the state of an accessory, for example, turning on a Light bulb.
   */
  async setActive(value: CharacteristicValue) {    
    if (this.thermostatService) {
      if (this.isRepeatedWrite('setActive', value)) {
        return;
      }
      this.platform.log.info(`setActive(${value})`, this.accessory.displayName);
      if (!Number(value)) {
        this.pendingTimer = undefined;
      } else if (!this.obj?.getActive()) {
        this.poweredOnAt = Date.now();
        // The timer may have been chosen long ago; the heater keeps it while off and drops it now
        const hours = this.obj?.getTimerHours() ?? 0;
        if (hours) {
          this.keepTimer(hours);
        }
      }
    
      try {
        this.obj?.setActive(value as number);
        await this.sendCommand({ D03102: Number(value) });
      } catch (error) {
        // Let the next tap try again
        this.lastWrites.delete('setActive');
        this.handleError(error, `setActive(${value}):`);
      }
    } else {
      this.platform.log.error(`setActive(${value}): No service`, this.accessory.displayName);
    }
  }

  /**
   * Handle "SET" requests from HomeKit
   * These are sent when the user changes the state of an accessory, for example, turning on a Light bulb.
   */
  async setSwingMode(value: CharacteristicValue) {
    if (this.thermostatService) {
      if (this.isRepeatedWrite('setSwingMode', value)) {
        return;
      }
      this.platform.log.info(`setSwingMode(${value})`, this.accessory.displayName);

      try {
        const enabled = value as boolean;
        const swingValue = enabled ? (this.obj?.swingConfig ?? SWING_CONFIG[this.deviceModelOverride ?? DeviceModel.CX5120]).setMultiplier : 0;
        this.obj?.setSwingMode(enabled);
        await this.sendCommand({ D0320F: swingValue });
        this.refreshCharacteristics();
      } catch (error) {
        // Let the next tap try again
        this.lastWrites.delete('setSwingMode');
        this.handleError(error, `setSwingMode(${value}):`);
      }
    } else {
      this.platform.log.error(`setSwingMode(${value}): No service`, this.accessory.displayName);
    }
  }

  /**
   * Handle "SET" requests from HomeKit
   * These are sent when the user changes the state of an accessory, for example, turning on a Light bulb.
   */
  async setLight(value: CharacteristicValue) {    
    if (this.lightService) {
      if (this.isRepeatedWrite('setLight', value)) {
        return;
      }
      this.platform.log.info(`setLight(${value})`, this.accessory.displayName);
    
      try {
        this.obj?.setLightStatus(value as number);
        await this.sendCommand({ D03105: Number(value) });
        this.refreshCharacteristics();
      } catch (error) {
        // Let the next tap try again
        this.lastWrites.delete('setLight');
        this.handleError(error, `setLight(${value}):`);
      }
    } else {
      this.platform.log.error(`setLight(${value}): No service`, this.accessory.displayName);
    }
  }

  /**
   * Handle "SET" requests from HomeKit
   * These are sent when the user changes the state of an accessory, for example, turning on a Light bulb.
   */
  async setBeep(value: CharacteristicValue) {    
    if (this.beepService) {
      if (this.isRepeatedWrite('setBeep', value)) {
        return;
      }
      this.platform.log.info(`setBeep(${value})`, this.accessory.displayName);
    
      try {
        this.obj?.setBeepStatus(value as number);
        await this.sendCommand({ D03130: (value as number) > 0 ? 100 : 0 });
        this.refreshCharacteristics();
      } catch (error) {
        // Let the next tap try again
        this.lastWrites.delete('setBeep');
        this.handleError(error, `setBeep(${value}):`);
      }
    } else {
      this.platform.log.error(`setBeep(${value}): No service`, this.accessory.displayName);
    }
  }

  /**
   * Handle "SET" requests from HomeKit
   * These are sent when the user changes the state of an accessory, for example, turning on a Light bulb.
   */
  async setAutoPlusAI(value: CharacteristicValue) {    
    if (this.autoPlusAIService) {
      if (this.isRepeatedWrite('setAutoPlusAI', value)) {
        return;
      }
      this.platform.log.info(`setAutoPlusAI(${value})`, this.accessory.displayName);
    
      try {
        this.obj?.setAutoPlusAIStatus(value as number);
        await this.sendCommand({ D03180: Number(value) });
        this.refreshCharacteristics();
      } catch (error) {
        // Let the next tap try again
        this.lastWrites.delete('setAutoPlusAI');
        this.handleError(error, `setAutoPlusAI(${value}):`);
      }
    } else {
      this.platform.log.error(`setAutoPlusAI(${value}): No service`, this.accessory.displayName);
    }
  }


  /**
   * Handle "SET" requests from HomeKit
   * These are sent when the user changes the state of an accessory, for example, turning on a Light bulb.
   */
  async setTemperatureUnits(value: CharacteristicValue) {
    if (this.thermostatService) {
      this.platform.log.info(`setTemperatureUnits(${value})`, this.accessory.displayName);
    
      try {
        this.obj?.setTemperatureUnit(value as number);
        this.thermostatService.updateCharacteristic(this.platform.Characteristic.TemperatureDisplayUnits, value);
        if (this.obj) {
          this.thermostatService.updateCharacteristic(this.platform.Characteristic.CurrentTemperature, this.obj.getCurrentTemp());
          this.thermostatService.updateCharacteristic(this.platform.Characteristic.TargetTemperature, this.obj.getTargetTemperature());
        }
      } catch (error) {
        this.handleError(error, `setTemperatureUnits(${value}):`);
      }
    } else {
      this.platform.log.error(`setTemperatureUnits(${value}): No service`, this.accessory.displayName);
    }
  }


  /**
   * Handle "SET" requests from HomeKit
   * These are sent when the user changes the state of an accessory, for example, turning on a Light bulb.
   */
  async setTargetTemperature(value: CharacteristicValue) {    
    if (this.thermostatService) {
      if (this.isRepeatedWrite('setTargetTemperature', value)) {
        return;
      }
      this.platform.log.info(`setTargetTemperature(${value})`, this.accessory.displayName);
    
      try {
        this.obj?.setTargetTemperature(value as number);
        await this.sendCommand({ D0310E: Number(value) });
        this.refreshCharacteristics();
      } catch (error) {
        // Let the next tap try again
        this.lastWrites.delete('setTargetTemperature');
        this.handleError(error, `setTargetTemperature(${value}):`);
      }
    } else {
      this.platform.log.error(`setTargetTemperature(${value}): No service`, this.accessory.displayName);
    }
  }

  
  /**
   * Handle "SET" requests from HomeKit
   * These are sent when the user changes the state of an accessory, for example, turning on a Light bulb.
   */
  async setMode(value: Mode) {    
    if (this.thermostatService) {
      if (this.isRepeatedWrite('setMode', value)) {
        return;
      }
      this.platform.log.info(`setMode(${value})`, this.accessory.displayName);
      
      try {
        this.obj?.setMode(value);
        await this.sendCommand({ D0310C: Number(value) });
      } catch (error) {
        // Let the next tap try again
        this.lastWrites.delete('setMode');
        this.handleError(error, `setMode(${value}):`);
      }
    } else {
      this.platform.log.error(`setMode(${value}): No service`, this.accessory.displayName);
    }
  }

  async setCurrentHeatingCoolingState(value: CharacteristicValue) {
    if (this.thermostatService) {
      this.platform.log.info(`setCurrentHeatingCoolingState(${value})`, this.accessory.displayName);
      switch(value){
      case this.platform.Characteristic.CurrentHeatingCoolingState.OFF:
        await this.setActive(this.platform.Characteristic.Active.INACTIVE);
        break;
      case this.platform.Characteristic.CurrentHeatingCoolingState.COOL:
        await this.setActive(this.platform.Characteristic.Active.ACTIVE);
        await this.setMode(Mode.ventilation);
        break;
      case this.platform.Characteristic.CurrentHeatingCoolingState.HEAT:
        await this.setActive(this.platform.Characteristic.Active.ACTIVE);
        await this.setMode(Mode.high);
        break;
      }
    } else {
      this.platform.log.error(`setCurrentHeatingCoolingState(${value}): No service`, this.accessory.displayName);
    }
  }

  async setTargetHeatingCoolingState(value: CharacteristicValue) {
    if (this.thermostatService) {
      this.platform.log.info(`setTargetHeatingCoolingState(${value})`, this.accessory.displayName);

      switch(value){
      case this.platform.Characteristic.TargetHeatingCoolingState.OFF:
        await this.setActive(this.platform.Characteristic.Active.INACTIVE);
        break;
      case this.platform.Characteristic.TargetHeatingCoolingState.COOL:
        await this.setActive(this.platform.Characteristic.Active.ACTIVE);
        await this.setMode(Mode.ventilation);
        break;
      case this.platform.Characteristic.TargetHeatingCoolingState.HEAT:
        await this.setActive(this.platform.Characteristic.Active.ACTIVE);
        await this.setMode(Mode.high);
        break;
      case this.platform.Characteristic.TargetHeatingCoolingState.AUTO:
        await this.setActive(this.platform.Characteristic.Active.ACTIVE);
        await this.setMode(Mode.auto);
        break;
      }
      this.refreshCharacteristics();

    } else {
      this.platform.log.error(`setTargetHeatingCoolingState(${value}): No service`, this.accessory.displayName);
    }
  }

  /** A timer switch: on sets that duration (replacing any other), off cancels it if it is the one running */
  async setTimerSwitch(hours: number, value: CharacteristicValue) {
    // The Home app repeats the same write many times while a switch is dragged, so only a change is sent.
    // This also ignores turning off a switch that is not the one running
    const previous = this.obj?.getTimerHours() ?? 0;
    if (Boolean(value) === (previous === hours)) {
      return;
    }
    const wanted = value ? hours : 0;
    this.platform.log.info(`setTimer(${wanted})`, this.accessory.displayName);
    this.pendingTimer = undefined;
    if (wanted && (!this.obj?.getActive() || Date.now() - this.poweredOnAt < SmartFanHeaterAccessory.STARTUP_MS)) {
      this.keepTimer(wanted);
    }

    try {
      this.obj?.setTimerHours(wanted);
      // Turn the other timer switches off right away
      this.refreshCharacteristics();
      await this.sendCommand({ D03110: timerValue(wanted) });
    } catch (error) {
      this.pendingTimer = undefined;
      // Put the switches back, so that tapping again sends the command again
      if (this.obj?.getTimerHours() === wanted) {
        this.obj?.setTimerHours(previous);
        this.refreshCharacteristics();
      }
      this.handleError(error, `setTimer(${wanted}):`);
    }
  }

  private keepTimer(hours: number) {
    this.pendingTimer = { hours, until: Date.now() + SmartFanHeaterAccessory.PENDING_TIMER_MS };
  }

  /** The heater reports being on: once it has settled, send the timer it is about to clear, or already has */
  private sendPendingTimerWhenSettled() {
    if (!this.pendingTimer || !this.obj?.getActive() || this.settleTimeout) {
      return;
    }
    this.settleTimeout = setTimeout(() => {
      this.settleTimeout = undefined;
      void this.sendPendingTimer();
    }, SmartFanHeaterAccessory.SETTLE_MS);
  }

  private async sendPendingTimer() {
    const pending = this.pendingTimer;
    this.pendingTimer = undefined;
    if (!pending || Date.now() > pending.until || !this.obj?.getActive()) {
      return;
    }
    this.platform.log.info(`The heater is on, setting the timer again: ${pending.hours}h`, this.accessory.displayName);
    try {
      this.obj.setTimerHours(pending.hours);
      this.refreshCharacteristics();
      await this.sendCommand({ D03110: timerValue(pending.hours) });
    } catch (error) {
      this.handleError(error, `setTimer(${pending.hours}):`);
    }
  }

  /**
   * Push the current state of the device object into HomeKit. Used when a status arrives, and
   * after a command succeeds, so related values (like the heating state shown on the thermostat
   * tile) follow the command at once instead of waiting for the next status.
   */
  private refreshCharacteristics() {
    if (!this.obj) {
      return;
    }

    // Required Characteristics
    if (!this.obj.getActive()) {
      this.thermostatService!.updateCharacteristic(this.platform.Characteristic.CurrentHeatingCoolingState,
        this.platform.Characteristic.CurrentHeatingCoolingState.OFF);
      this.thermostatService!.updateCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState, 
        this.platform.Characteristic.TargetHeatingCoolingState.OFF);
    } else {
      switch(this.obj.getMode()) {
      case Mode.auto:
        this.thermostatService!.updateCharacteristic(this.platform.Characteristic.CurrentHeatingCoolingState,
          this.platform.Characteristic.CurrentHeatingCoolingState.HEAT);
        this.thermostatService!.updateCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState, 
          this.platform.Characteristic.TargetHeatingCoolingState.AUTO);
        break;
      case Mode.ventilation:
        this.thermostatService!.updateCharacteristic(this.platform.Characteristic.CurrentHeatingCoolingState,
          this.platform.Characteristic.CurrentHeatingCoolingState.COOL);
        this.thermostatService!.updateCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState, 
          this.platform.Characteristic.TargetHeatingCoolingState.COOL);
        break;
      default:
        this.thermostatService!.updateCharacteristic(this.platform.Characteristic.CurrentHeatingCoolingState,
          this.platform.Characteristic.CurrentHeatingCoolingState.HEAT);
        this.thermostatService!.updateCharacteristic(this.platform.Characteristic.TargetHeatingCoolingState, 
          this.platform.Characteristic.TargetHeatingCoolingState.HEAT);
        break;
      }
    }
    this.thermostatService!.updateCharacteristic(this.platform.Characteristic.CurrentTemperature, this.obj.getCurrentTemp());      
    this.thermostatService!.updateCharacteristic(this.platform.Characteristic.TargetTemperature, this.obj.getTargetTemperature());
    
    // Optional Characteristics
    this.thermostatService!.updateCharacteristic(this.platform.Characteristic.Name, this.obj.getName());

    // Light and buttons
    if (this.swingService) {
      this.swingService.updateCharacteristic(this.platform.Characteristic.On, this.obj.isSwingEnabled());
    }

    if (this.lightService) {
      this.lightService.updateCharacteristic(this.platform.Characteristic.On, this.obj.getLightStatus());
    }

    if (this.beepService) {
      this.beepService.updateCharacteristic(this.platform.Characteristic.On, this.obj.getBeepStatus());
    }

    if (this.autoPlusAIService) {
      this.autoPlusAIService.updateCharacteristic(this.platform.Characteristic.On, this.obj.getAutoPlusAIStatus());
    }

    for (const [hours, service] of this.timerServices) {
      service.updateCharacteristic(this.platform.Characteristic.On, this.obj.getTimerHours() === hours);
    }
  }

  async onPollData(data: string, cached: boolean = false) {
    data = data.toString().replace(/\n$/, '');
    this.platform.log.debug('onPollData', this.accessory.displayName);
    this.platform.log.debug(`onPollData: ${data}`, this.accessory.displayName);
    try {
      // Update object
      if (this.obj) {
        this.obj.updateObj(data);
      } else {
        this.obj = new SmartFanHeater(this.platform, data, this.deviceModelOverride);
        this.platform.log.info(`Device model detected: ${this.obj.getDeviceModel()}`, this.accessory.displayName);
      }

      // update accessory information
      this.accessory.getService(this.platform.Service.AccessoryInformation)!
        .updateCharacteristic(this.platform.Characteristic.FirmwareRevision, this.obj.getFirmware())
        .updateCharacteristic(this.platform.Characteristic.Model, this.obj.getModel());
            
      // Not for the restored copy, which says nothing about the heater now
      if (!cached) {
        this.sendPendingTimerWhenSettled();
      }
      this.refreshCharacteristics();

      // Remember real device data (not the restored copy) for the next restart
      if (!cached) {
        this.rememberStatus(data);
      }

    } catch(error) {
      this.handleError(error, 'onPollData(...):');
    }
  }
}


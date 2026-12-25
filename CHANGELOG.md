# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [2.2.0] - 2026-12-25
- The plugin now talks to the heater itself. Python and `phipsair` are no longer needed
- Auto-detection of the deviceId takes a second or two instead of up to several minutes
- A command that gets no answer is sent again and given up on after about 10 seconds instead of 60, so it does not hold up the commands behind it
- Ignore the identical writes the Home app repeats while a control is dragged, so the device gets one command. The same value is sent again after 2 seconds without repeats
- Accept commands before the device has sent its first status. They were rejected with "No service or object" until something else made the device report
- Give names to the Oscillation, Backlight, Beep, Auto Plus and timer controls, so the Home app does not call them all "Switch". A name given in the app is kept. The numbered generic names the Home app writes over them after pairing are replaced again, in any language
- Optional sleep timer switches: type the durations (1 to 12 hours) in `timerHours`; none by default. The heater clears its timer when it is turned on, so a timer chosen before turning it on from HomeKit, or in the same automation, is sent again 3 seconds after the heater is on
- Reconnect to a device that stops sending its status: 5 seconds after a command that gets no status back, and after 5 minutes without any status (a command that changes nothing does not count). Before, HomeKit could show an old state for days until Homebridge was restarted
- Fix on, off, on tapped while the first "on" was still running ending with the device off
- Show the backlight as on in HomeKit when it is on. The device reports 100, which HomeKit read as off

## [2.1.9] - 2026-12-20
- Add the `supports-hap` keyword to `package.json`, as the Homebridge verification checks require
- Settings schema: mark required fields with a `required` list on the object (as JSON Schema defines it) instead of `"required": true` on each field. The settings screen behaves the same

## [2.1.8] - 2026-12-20
- Catch and log errors while setting up devices at startup instead of leaving an unhandled rejection. A device that fails to set up no longer stops the others, and its cached accessory is kept in HomeKit instead of being removed

## [2.1.7] - 2026-12-20
- README: remove the header image, which combined the Philips and Homebridge logos
- README: point the npm badges at this package (they showed another plugin's version and downloads) and remove the "verified by Homebridge" badge, since the plugin is not verified

## [2.1.6] - 2026-12-20
- After a command, update the related values in HomeKit at once (for example the "Heating" or "Off" state on the thermostat tile) instead of waiting for the next status from the device, which can take 14 seconds or minutes
- Fix the internal Auto Plus value so it reads back as on after switching it on
- Commands to a device now run one at a time. A command that is still waiting is replaced by a newer one for the same setting, and an identical command to the one already running shares its result
- Log how long each command took ("Command D03102=1 done after 4.2s", including time spent waiting in the queue) in debug mode, as a warning when it takes 5 seconds or more, and failures with their duration

## [2.1.5] - 2026-12-20
- Add `enableOscillation` and `enableAutoPlus` options (default `true`) to hide the Oscillation and Auto Plus switches; a hidden switch is also removed from the cached accessory

## [2.1.4] - 2026-12-20
- Remember the last known state of each device and show it right after Homebridge starts, instead of default values until the device sends its first status (which can take minutes)
- README: document which switches the plugin creates and that the generic "Switch N" numbering shifts when Beep or Backlight are disabled

## [2.1.3] - 2026-12-20
- deviceId auto-detection: wait up to 90s (was 30s) for the device to answer, since an idle device has taken 34s to answer a status request
- Log how long the device took to answer status, both during auto-detection and for the first poll update

## [2.1.2] - 2026-12-20
- Restart the `phipsair` poll process (with back-off) when it exits unexpectedly, instead of leaving the accessory stale until Homebridge restarts
- Run `phipsair` and `python3` with `execFile` instead of building shell command strings
- Fix command timeout: `sendCommand` treated its timeout in seconds as minutes (1 hour instead of 60 seconds)
- Declare Homebridge `^2.0.0` (stable) in `engines` instead of the 2.0 beta; do not fail when no `devices` are configured
- Publish to npm automatically from GitHub Actions when a release is published

## [2.1.1] - 2026-12-20
- deviceId auto-detection: log stderr, stdout, exit code and timeout when `phipsair` fails
- deviceId auto-detection: retry up to 3 times before giving up
- Fall back to the cached deviceId (same IP) instead of removing the accessory from HomeKit when auto-detection fails
- Rename the "Auto+" switch to "Auto Plus" (the old name was rejected by HAP-NodeJS); the old service is removed automatically
- Exclude `.claude` local settings from the npm package
- Declare support for Node.js 26 in `engines`
- Remove unused `homebridge-lib` dependency (the plugin no longer has runtime dependencies)
- Test on Node.js 22, 24 and 26 in CI
- Update dependencies

## [2.1.0] - 2026-02-16
- Update dependencies
- Merge [PR#119](https://github.com/agmv/homebridge-philipsairplus-platform/pull/119) from [Jeko](https://github.com/LeJeko) 

## [2.0.9] - 2025-11-25
- Update dependencies

## [2.0.8] - 2025-11-23
- Update dependencies
- Fix device initiation to respect characteristics accepted values

## [2.0.5] - 2025-06-30
- Fix module resolution (reported: https://github.com/homebridge/homebridge-plugin-template/issues/84)

## [2.0.4] - 2025-06-30
- Updated dependencies

## [2.0.3] - 2025-03-08
- Fixed temperature step to be 1°
- Added additional logging for longPoll callback

## [2.0.2] - 2025-03-08
- Bug fixing

## [2.0.1] - 2025-03-08
- Improved logging messages

## [2.0.0] - 2025-03-08
- Major refactoring. Accessories now are mapped to a thermostat with additional switches for other functions: swing, backlight, sounds, Auto+ AI

## [1.0.26] - 2025-03-07
- Fix bug on accessory creation

## [1.0.25] - 2025-03-07
- Revert ability to set heating threshold temperature
- Map accessory as thermostat

## [1.0.24] - 2025-03-07
- Updated dependencies
- Ability to set heating threshold temperature, or target temperature

## [1.0.23] - 2025-02-17
- Updated dependencies
- Fixed poll mechanism

## [1.0.22] - 2025-02-03
- Updated dependencies

## [1.0.21] - 2025-01-21
- Updated dependencies

## [1.0.18] - 2024-12-27
- Moved debug configuration to the device configuration to support debug per device

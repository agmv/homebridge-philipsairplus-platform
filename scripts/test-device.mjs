// Runs every command the plugin knows against a real device, checks the status it reports after each one,
// pauses so you can look at the Air+ app, and then puts the settings back. THIS CHANGES THE DEVICE.
// Usage: npm run build && node scripts/test-device.mjs <ip address> [seconds to pause after each step]
import { PhilipsCoapClient } from '../dist/protocol/client.js';

const [host, pause = '10'] = process.argv.slice(2);
if (!host) {
  console.error('Usage: node scripts/test-device.mjs <ip address> [pause seconds]');
  process.exit(1);
}

// [what to look for in the app, key, value sent, value the device should report]
const steps = [
  ['Power ON', 'D03102', 1],
  ['Mode: high heat', 'D0310C', 65],
  ['Mode: low heat', 'D0310C', 66],
  ['Mode: medium heat', 'D0310C', 67],
  ['Mode: fan only (no heat)', 'D0310C', -127],
  ['Mode: auto', 'D0310C', 0],
  ['Target temperature 25 °C', 'D0310E', 25],
  ['Target temperature 20 °C', 'D0310E', 20],
  ['Oscillation ON', 'D0320F', 17222, 17920],
  ['Oscillation OFF', 'D0320F', 0],
  ['Backlight ON', 'D03105', 1, 100],
  ['Backlight OFF', 'D03105', 0],
  ['Beep OFF', 'D03130', 0],
  ['Beep ON', 'D03130', 100],
  ['Auto Plus OFF', 'D03180', 0],
  ['Auto Plus ON', 'D03180', 1],
  ['Power OFF', 'D03102', 0],
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const time = () => new Date().toTimeString().slice(0, 8);
const say = (text) => console.log(`${time()} ${text}`);
const client = new PhilipsCoapClient(host);
let status;
let updates = 0;

const waitFor = async (condition, seconds) => {
  for (let i = 0; i < seconds * 10; i++) {
    if (status && condition()) {
      return true;
    }
    await sleep(100);
  }
  return false;
};

await client.connect();
client.observeStatus((s) => {
  status = s;
  updates++;
}, (error) => say(`error: ${error.message}`));
say('Synced. Waiting for the first status (an idle heater can take several minutes)...');
if (!await waitFor(() => true, 600)) {
  say('No status after 10 minutes. Nothing was changed.');
  client.close();
  process.exit(1);
}
const original = { ...status };
const keys = ['D0310C', 'D0310E', 'D0320F', 'D03105', 'D03130', 'D03180', 'D03102'];
say(`${original.D01S03}: settings before the test ${keys.map((k) => `${k}=${original[k]}`).join(' ')}`);

let restored = false;
async function restore() {
  if (restored) {
    return;
  }
  restored = true;
  say('Restoring the settings from before the test...');
  // Power goes last: changing another setting might switch the heater on
  for (const key of keys) {
    if (original[key] === undefined) {
      continue;
    }
    // Oscillation and backlight report a different number from the one that switches them on
    const on = { D0320F: 17222, D03105: 1 }[key];
    const value = on && original[key] !== 0 ? on : original[key];
    await client.setValues({ [key]: value }).catch((error) => say(`could not restore ${key}: ${error.message}`));
    await sleep(500);
  }
  await sleep(3000);
  const wrong = keys.filter((k) => original[k] !== status[k]);
  say(wrong.length ? `NOT restored: ${wrong.map((k) => `${k}=${status[k]} (was ${original[k]})`).join(' ')}` : 'Settings restored.');
}
process.once('SIGINT', async () => {
  await restore();
  process.exit(130);
});

const results = [];
try {
  for (const [index, [label, key, value, reported = value]] of steps.entries()) {
    say(`[${index + 1}/${steps.length}] ${label}  (${key}=${value})`);
    const before = updates;
    let outcome;
    try {
      await client.setValues({ [key]: value });
      const matched = await waitFor(() => status[key] === reported, 30);
      outcome = matched ? `PASS${updates === before ? ' (already set, no new status)' : ''}` : `FAIL: reports ${key}=${status[key]}`;
    } catch (error) {
      outcome = `FAIL: ${error.message}`;
    }
    results.push([label, outcome]);
    say(`    ${outcome}. Check the Air+ app (${pause}s)`);
    await sleep(Number(pause) * 1000);
  }
} finally {
  await restore();
  say('Summary:');
  results.forEach(([label, outcome]) => console.log(`  ${outcome.startsWith('PASS') ? 'PASS' : 'FAIL'}  ${label}`));
  client.close();
}

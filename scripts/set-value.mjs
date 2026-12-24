// Experiment: send a command with the TypeScript client. THIS CHANGES THE DEVICE.
// Usage: npm run build && node scripts/set-value.mjs <ip address> <key=value>...
// Examples: D03102=1 (on), D03102=0 (off), D0310E=22 (target temperature)
import { PhilipsCoapClient } from '../dist/protocol/client.js';

const [host, ...pairs] = process.argv.slice(2);
if (!host || !pairs.length || !pairs.every((pair) => /^\w+=-?\d+$/.test(pair))) {
  console.error('Usage: node scripts/set-value.mjs <ip address> <key=number>...');
  process.exit(1);
}
const values = Object.fromEntries(pairs.map((pair) => pair.split('=')).map(([key, value]) => [key, Number(value)]));

const started = Date.now();
const at = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
const client = new PhilipsCoapClient(host);

try {
  await client.connect();
  console.log(`${at()} synced`);
  await client.setValues(values);
  console.log(`${at()} accepted: ${JSON.stringify(values)}`);
  client.close();
} catch (error) {
  console.error(`${at()} ${error.message}`);
  client.close();
  process.exit(1);
}

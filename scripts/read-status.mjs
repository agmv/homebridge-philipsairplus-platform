// Experiment: read a device's status with the TypeScript client. It only reads; it changes nothing.
// Usage: npm run build && node scripts/read-status.mjs <ip address> [seconds to listen]
import { PhilipsCoapClient } from '../dist/protocol/client.js';

const [host, seconds = '120'] = process.argv.slice(2);
if (!host) {
  console.error('Usage: node scripts/read-status.mjs <ip address> [seconds]');
  process.exit(1);
}

const started = Date.now();
const at = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
const client = new PhilipsCoapClient(host);
let count = 0;

try {
  console.log(`${at()} synced, key ${await client.connect()}`);
  client.observeStatus(
    (status) => console.log(`${at()} status #${++count}: ${JSON.stringify(status)}`),
    (error) => console.error(`${at()} error: ${error.message}`),
  );
  setTimeout(() => {
    console.log(`${at()} done, ${count} status message(s)`);
    client.close();
    process.exit(count ? 0 : 2);
  }, Number(seconds) * 1000);
} catch (error) {
  console.error(`${at()} ${error.message}`);
  client.close();
  process.exit(1);
}

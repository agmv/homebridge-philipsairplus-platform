import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { test } from 'node:test';

import { AirControlHandler } from '../dist/airControlHandler.js';
import { CoapType, decodeMessage, encodeMessage } from '../dist/protocol/coap.js';
import { decrypt, encrypt } from '../dist/protocol/encryption.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Behaves like the heater: nothing is sent to a new observer, and a change is reported to the latest one only
async function fakeHeater() {
  const socket = createSocket('udp4');
  const heater = { state: { D03102: 0, D03130: 100 }, commands: [], observes: 0, observer: undefined, silent: false };
  const send = (to, token, payload) => socket.send(encodeMessage({ type: CoapType.NON, code: 69, messageId: 1, token,
    options: [], payload: Buffer.from(payload) }), to.port, to.address);
  socket.on('message', (data, from) => {
    const request = decodeMessage(data);
    if (heater.silent) {
      return;
    }
    const path = request.options.filter((o) => o.number === 11).map((o) => o.value.toString()).join('/');
    if (path === 'sys/dev/sync') {
      send(from, request.token, '00000001');
    } else if (path === 'sys/dev/status') {
      heater.observes++;
      heater.observer = { from, token: request.token };
    } else if (path === 'sys/dev/info') {
      send(from, request.token, JSON.stringify({ device_id: 'abc', modelid: 'CX5120/11' }));
    } else if (path === 'sys/dev/control') {
      const values = JSON.parse(decrypt(request.payload.toString())).state.desired;
      delete values.CommandType;
      delete values.DeviceId;
      delete values.EnduserId;
      send(from, request.token, '{"status":"success"}');
      heater.commands.push(values);
      const changed = Object.entries(values).some(([key, value]) => heater.state[key] !== value);
      Object.assign(heater.state, values);
      if (changed && heater.observer) {
        const report = encrypt(JSON.stringify({ state: { reported: heater.state } }), '00000001');
        send(heater.observer.from, heater.observer.token, report);
      }
    }
  });
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  heater.port = socket.address().port;
  heater.close = () => socket.close();
  return heater;
}

function handler(port) {
  const log = [];
  const mk = (level) => (...parts) => log.push(`${level} ${parts.join(' ')}`);
  const platform = { log: { debug: mk('debug'), info: mk('info'), warn: mk('warn'), error: mk('error') }, api: { on: () => {} } };
  class Handler extends AirControlHandler {
    statuses = [];
    async onPollData(data) {
      this.statuses.push(JSON.parse(data));
    }
  }
  const made = new Handler(platform, { context: { device: { ip_address: '127.0.0.1', port, name: 'T' } } });
  made.log = log;
  return made;
}

test('commands arrive, changes come back, and lost observation is taken again', { timeout: 30_000 }, async () => {
  const heater = await fakeHeater();
  const h = handler(heater.port);
  try {
    h.startObserving();
    await sleep(200);
    assert.equal(heater.observes, 1);
    assert.equal(h.statuses.length, 0);

    await h.sendCommand({ D03102: 1 });
    await sleep(100);
    assert.equal(h.statuses.at(-1).D03102, 1);

    // the same value again brings no report, and that is not a reason to reconnect
    await h.sendCommand({ D03102: 1 });
    await sleep(5500);
    assert.equal(heater.observes, 1);

    // something else takes over the reports: the next change brings none, so it observes again
    heater.observer = undefined;
    await h.sendCommand({ D03102: 0 });
    await sleep(5500);
    assert.equal(heater.observes, 2);
    await h.sendCommand({ D03102: 1 });
    await sleep(100);
    assert.equal(h.statuses.at(-1).D03102, 1);

    // a command waiting behind a newer one for the same setting is not sent
    const before = heater.commands.length;
    await Promise.all([h.sendCommand({ D03130: 0 }), h.sendCommand({ D03102: 0 }), h.sendCommand({ D03102: 1 })]);
    assert.deepEqual(heater.commands.slice(before), [{ D03130: 0 }, { D03102: 1 }]);
  } finally {
    h.stop();
    heater.close();
  }
});

test('an unreachable device fails the command in time and works once it is back', { timeout: 40_000 }, async () => {
  const heater = await fakeHeater();
  heater.silent = true;
  const h = handler(heater.port);
  try {
    h.startObserving();
    const started = Date.now();
    await assert.rejects(h.sendCommand({ D03102: 1 }));
    assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
    heater.silent = false;
    await h.sendCommand({ D03102: 1 });
    await sleep(100);
    assert.equal(h.statuses.at(-1).D03102, 1);
    assert.equal(h.log.filter((line) => line.startsWith('warn Cannot reach')).length, 1);
  } finally {
    h.stop();
    heater.close();
  }
});

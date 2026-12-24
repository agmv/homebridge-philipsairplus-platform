import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { test } from 'node:test';

import { PhilipsCoapClient } from '../dist/protocol/client.js';
import { CoapType, decodeMessage, encodeMessage } from '../dist/protocol/coap.js';
import { decrypt, encrypt, nextKey } from '../dist/protocol/encryption.js';

const message = (over) => ({
  type: CoapType.NON, code: 1, messageId: 0x1234, token: Buffer.from('abcd'), options: [], payload: Buffer.alloc(0), ...over,
});

test('CoAP messages survive encoding, including long options', () => {
  const sent = message({ options: [{ number: 11, value: Buffer.from('sys') }, { number: 300, value: Buffer.alloc(20, 1) }],
    payload: Buffer.from('hi') });
  assert.deepEqual(decodeMessage(encodeMessage(sent)), sent);
});

test('CoAP request has the expected bytes', () => {
  const bytes = encodeMessage(message({ token: Buffer.from([1]), options: [
    { number: 11, value: Buffer.from('sys') }, { number: 6, value: Buffer.alloc(0) }] }));
  assert.equal(bytes.toString('hex'), '510112340160' + '53737973');
});

test('garbage is rejected', () => {
  for (const hex of ['', '00', 'ff000000', '5901000000', '51011234015f']) {
    assert.equal(decodeMessage(Buffer.from(hex, 'hex')), undefined, hex);
  }
});

test('encryption round trip, key counter and tampering', () => {
  assert.equal(nextKey('0000000F'), '00000010');
  assert.equal(nextKey('FFFFFFFF'), '00000000');
  const payload = encrypt('{"a":1,"é":"ç"}', '1A2B3C4D');
  assert.equal(decrypt(payload), '{"a":1,"é":"ç"}');
  assert.throws(() => decrypt(payload.slice(0, -1) + (payload.endsWith('0') ? '1' : '0')), /digest/);
});

test('ciphertext matches openssl for the same key and IV', () => {
  const md5 = createHash('md5').update('JiangPan1A2B3C4D').digest('hex').toUpperCase();
  const hex = (text) => Buffer.from(text).toString('hex');
  const expected = execFileSync('openssl', ['enc', '-aes-128-cbc', '-K', hex(md5.slice(0, 16)), '-iv', hex(md5.slice(16))],
    { input: 'hello device' }).toString('hex').toUpperCase();
  assert.equal(encrypt('hello device', '1A2B3C4D').slice(8, -64), expected);
});

// A stand-in device on this computer: drops the first sync, then answers, then reports the status twice,
// the second time as a confirmable message
test('syncs after a lost request and receives status updates', async () => {
  const device = createSocket('udp4');
  const acks = [];
  let syncs = 0;
  device.on('message', (data, from) => {
    const request = decodeMessage(data);
    const reply = (over) => device.send(encodeMessage(message({ code: 69, token: request.token, ...over })), from.port, from.address);
    if (request.type === CoapType.ACK) {
      acks.push(request.messageId);
      return;
    }
    const path = request.options.filter((o) => o.number === 11).map((o) => o.value.toString()).join('/');
    if (path === 'sys/dev/sync' && ++syncs > 1) {
      reply({ payload: Buffer.from('0000ABCD') });
    } else if (path === 'sys/dev/status') {
      assert.ok(request.options.some((o) => o.number === 6), 'asks to observe');
      const status = (power) => Buffer.from(encrypt(JSON.stringify({ state: { reported: { D03102: power } } }), '00000001'));
      reply({ payload: status(0) });
      reply({ payload: status(1), type: CoapType.CON, messageId: 77 });
    }
  });
  await new Promise((resolve) => device.bind(0, '127.0.0.1', resolve));
  const client = new PhilipsCoapClient('127.0.0.1', { port: device.address().port, syncRetryMs: 50 });
  try {
    assert.equal(await client.connect(), '0000ABCD');
    const seen = [];
    client.observeStatus((s) => seen.push(s.D03102), assert.fail);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(seen, [0, 1]);
    assert.deepEqual(acks, [77]);
  } finally {
    client.close();
    device.close();
  }
});

test('gives up when the device never answers', async () => {
  const device = createSocket('udp4');
  await new Promise((resolve) => device.bind(0, '127.0.0.1', resolve));
  const client = new PhilipsCoapClient('127.0.0.1', { port: device.address().port, syncRetryMs: 20, syncAttempts: 2 });
  try {
    await assert.rejects(client.connect(), /after 2 attempts/);
  } finally {
    client.close();
    device.close();
  }
});

// A stand-in device that records commands. `answer` decides what it replies to each one (undefined: nothing)
async function controlDevice(answer) {
  const device = createSocket('udp4');
  const commands = [];
  let syncs = 0;
  device.on('message', (data, from) => {
    const request = decodeMessage(data);
    const reply = (payload) => device.send(encodeMessage(message({ code: 69, token: request.token, payload: Buffer.from(payload) })),
      from.port, from.address);
    const path = request.options.filter((o) => o.number === 11).map((o) => o.value.toString()).join('/');
    if (path === 'sys/dev/sync') {
      reply(['00000010', '00000100'][syncs++] ?? '00001000');
    } else if (path === 'sys/dev/control') {
      const text = request.payload.toString();
      commands.push({ key: text.slice(0, 8), desired: JSON.parse(decrypt(text)).state.desired });
      const status = answer(commands.length);
      if (status) {
        reply(JSON.stringify({ status }));
      }
    }
  });
  await new Promise((resolve) => device.bind(0, '127.0.0.1', resolve));
  const client = new PhilipsCoapClient('127.0.0.1', { port: device.address().port, commandTimeoutMs: 50, commandAttempts: 3 });
  await client.connect();
  return { client, commands, syncs: () => syncs, close: () => {
    client.close(); device.close();
  } };
}

test('commands are sent one at a time, each with the next key', async () => {
  const { client, commands, syncs, close } = await controlDevice(() => 'success');
  try {
    await Promise.all([client.setValues({ D03102: 1 }), client.setValues({ D0310C: 0 })]);
    assert.deepEqual(commands.map((c) => c.key), ['00000011', '00000012']);
    assert.deepEqual(commands[0].desired, { CommandType: 'app', DeviceId: '', EnduserId: '', D03102: 1 });
    assert.equal(commands[1].desired.D0310C, 0);
    assert.equal(syncs(), 1);
  } finally {
    close();
  }
});

test('a refused or unanswered command is sent again after a new sync', async () => {
  const { client, commands, syncs, close } = await controlDevice((count) => [undefined, 'failed', 'success'][count - 1]);
  try {
    await client.setValues({ D03102: 1 });
    assert.deepEqual(commands.map((c) => c.key), ['00000011', '00000101', '00001001']);
    assert.equal(syncs(), 3);
  } finally {
    close();
  }
});

test('a command that keeps failing rejects, and the next one still runs', async () => {
  const { client, commands, close } = await controlDevice((count) => (count > 3 ? 'success' : 'failed'));
  try {
    const first = client.setValues({ D03102: 1 });
    const second = client.setValues({ D03102: 0 });
    await assert.rejects(first, /after 3 attempts/);
    await second;
    assert.equal(commands.length, 4);
  } finally {
    close();
  }
});

const until = async (condition) => {
  for (let i = 0; i < 100 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test('a status that cannot be read is reported and observing goes on', async () => {
  const device = createSocket('udp4');
  device.on('message', (data, from) => {
    const request = decodeMessage(data);
    const reply = (payload) => device.send(encodeMessage(message({ code: 69, token: request.token, payload: Buffer.from(payload) })),
      from.port, from.address);
    if (request.options.some((o) => o.number === 6)) {
      reply('not encrypted');
      reply(encrypt(JSON.stringify({ state: { reported: { D03102: 1 } } }), '00000001'));
    } else {
      reply('00000010');
    }
  });
  await new Promise((resolve) => device.bind(0, '127.0.0.1', resolve));
  const client = new PhilipsCoapClient('127.0.0.1', { port: device.address().port });
  const seen = [];
  const errors = [];
  try {
    await client.connect();
    client.observeStatus((s) => seen.push(s.D03102), (e) => errors.push(e.message));
    await until(() => seen.length);
    assert.deepEqual(seen, [1]);
    assert.equal(errors.length, 1);
  } finally {
    client.close();
    device.close();
  }
});

test('an unexpected confirmable message is reset', async () => {
  const device = createSocket('udp4');
  const resets = [];
  device.on('message', (data, from) => {
    const request = decodeMessage(data);
    if (request.type === CoapType.RST) {
      resets.push(request.messageId);
      return;
    }
    const send = (over) => device.send(encodeMessage(message({ code: 69, ...over })), from.port, from.address);
    send({ token: request.token, payload: Buffer.from('00000010') });
    send({ token: Buffer.from('zzzz'), type: CoapType.CON, messageId: 99 });
  });
  await new Promise((resolve) => device.bind(0, '127.0.0.1', resolve));
  const client = new PhilipsCoapClient('127.0.0.1', { port: device.address().port });
  try {
    await client.connect();
    await until(() => resets.length);
    assert.deepEqual(resets, [99]);
  } finally {
    client.close();
    device.close();
  }
});

test('commands are refused before connecting and after closing', async () => {
  await assert.rejects(new PhilipsCoapClient('127.0.0.1').setValues({ D03102: 1 }), /Not connected/);
  const { client, close } = await controlDevice(() => 'success');
  close();
  await assert.rejects(client.setValues({ D03102: 1 }), /Not connected/);
});

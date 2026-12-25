// Payload encryption of Philips Air+ devices, ported from phipsair (MIT, https://github.com/mfrister/phipsair).
//
// An encrypted payload is: 8 hex characters of key + AES-128-CBC ciphertext in hex + SHA-256 (hex) of the two.
// The AES key and IV come from the MD5 of a fixed secret and the 8 character key.
// MD5 and the public secret are weak, but the device derives its key this way: nothing else can talk to it. This
// also means anyone on the local network who knows the protocol can read and send these messages.
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';

const SECRET = 'JiangPan';

function keyAndIv(key: string): [Buffer, Buffer] {
  const hex = createHash('md5').update(SECRET + key).digest('hex').toUpperCase();
  // The two halves of the hex text itself (not of the bytes it stands for) are the AES key and IV
  return [Buffer.from(hex.slice(0, 16)), Buffer.from(hex.slice(16))];
}

function digestOf(data: string): string {
  return createHash('sha256').update(data).digest('hex').toUpperCase();
}

/** The key for the next message sent to the device */
export function nextKey(key: string): string {
  return ((parseInt(key, 16) + 1) >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

export function encrypt(plaintext: string, key: string): string {
  const cipher = createCipheriv('aes-128-cbc', ...keyAndIv(key));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]).toString('hex').toUpperCase();
  return key + ciphertext + digestOf(key + ciphertext);
}

export function decrypt(payload: string): string {
  const key = payload.slice(0, 8);
  const ciphertext = payload.slice(8, -64);
  if (digestOf(key + ciphertext) !== payload.slice(-64)) {
    throw new Error('Payload digest does not match');
  }
  const decipher = createDecipheriv('aes-128-cbc', ...keyAndIv(key));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'hex')), decipher.final()]).toString('utf8');
}

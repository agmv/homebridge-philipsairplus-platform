// The small part of CoAP (RFC 7252, with Observe from RFC 7641) that Philips Air+ devices need:
// non-confirmable requests and their responses. Written here so the plugin needs no runtime dependency.

export enum CoapType {
  CON = 0,
  NON = 1,
  ACK = 2,
  RST = 3,
}

export const CoapCode = {
  EMPTY: 0,
  GET: 1,
  POST: 2,
} as const;

export const CoapOption = {
  OBSERVE: 6,
  URI_PATH: 11,
} as const;

export interface CoapMessage {
  type: CoapType;
  code: number;
  messageId: number;
  token: Buffer;
  options: Array<{ number: number; value: Buffer }>;
  payload: Buffer;
}

// Option numbers and lengths above 12 are written as a marker nibble followed by one or two extra bytes
function extended(value: number): { nibble: number; extra: number[] } {
  if (value < 13) {
    return { nibble: value, extra: [] };
  }
  if (value < 269) {
    return { nibble: 13, extra: [value - 13] };
  }
  return { nibble: 14, extra: [(value - 269) >> 8, (value - 269) & 0xff] };
}

export function encodeMessage(message: CoapMessage): Buffer {
  const parts: Buffer[] = [
    Buffer.from([
      (1 << 6) | (message.type << 4) | message.token.length,
      message.code,
      message.messageId >> 8,
      message.messageId & 0xff,
    ]),
    message.token,
  ];
  let previous = 0;
  for (const option of [...message.options].sort((a, b) => a.number - b.number)) {
    const delta = extended(option.number - previous);
    const length = extended(option.value.length);
    parts.push(Buffer.from([(delta.nibble << 4) | length.nibble, ...delta.extra, ...length.extra]), option.value);
    previous = option.number;
  }
  if (message.payload.length) {
    parts.push(Buffer.from([0xff]), message.payload);
  }
  return Buffer.concat(parts);
}

/** Returns undefined for anything that is not a well-formed CoAP message */
export function decodeMessage(data: Buffer): CoapMessage | undefined {
  if (data.length < 4 || data[0] >> 6 !== 1) {
    return undefined;
  }
  const tokenLength = data[0] & 0x0f;
  let offset = 4 + tokenLength;
  if (tokenLength > 8 || offset > data.length) {
    return undefined;
  }
  const message: CoapMessage = {
    type: (data[0] >> 4) & 0x03,
    code: data[1],
    messageId: data.readUInt16BE(2),
    token: data.subarray(4, offset),
    options: [],
    payload: Buffer.alloc(0),
  };

  const readExtended = (nibble: number): number | undefined => {
    if (nibble < 13) {
      return nibble;
    }
    if (nibble === 13 && offset + 1 <= data.length) {
      return data[offset++] + 13;
    }
    if (nibble === 14 && offset + 2 <= data.length) {
      offset += 2;
      return data.readUInt16BE(offset - 2) + 269;
    }
    return undefined;
  };

  let number = 0;
  while (offset < data.length) {
    if (data[offset] === 0xff) {
      message.payload = data.subarray(offset + 1);
      break;
    }
    const header = data[offset++];
    const delta = readExtended(header >> 4);
    const length = delta === undefined ? undefined : readExtended(header & 0x0f);
    if (delta === undefined || length === undefined || offset + length > data.length) {
      return undefined;
    }
    number += delta;
    message.options.push({ number, value: data.subarray(offset, offset + length) });
    offset += length;
  }
  return message;
}

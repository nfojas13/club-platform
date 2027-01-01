import { describe, expect, it } from 'vitest';
import {
  encodeLine,
  isSocketPath,
  lineReader,
  MAX_LINE_BYTES,
  parseReply,
  parseRequest,
} from './protocol.js';

const MAC = '00:11:22:aa:bb:cc';
const PIPE = '\\\\.\\pipe\\club-lan-helper';

describe('isSocketPath', () => {
  it('takes an absolute path of at most 107 bytes, on Windows a pipe name', () => {
    expect(isSocketPath('/run/club-lan-helper/wake.sock', 'linux')).toBe(true);
    expect(isSocketPath(`/${'a'.repeat(106)}`, 'linux')).toBe(true);
    expect(isSocketPath(PIPE, 'win32')).toBe(true);
  });

  it.each([
    ['nothing', '', 'linux'],
    ['a relative path', 'run/wake.sock', 'linux'],
    ['the root alone', '/', 'linux'],
    ['108 bytes', `/${'a'.repeat(107)}`, 'linux'],
    ['108 bytes in fewer characters', `/${'é'.repeat(54)}`, 'linux'],
    ['an abstract socket', '\0wake', 'linux'],
    ['a zero byte', '/run/a\0b', 'linux'],
    ['a pipe name elsewhere', PIPE, 'linux'],
    ['a file path on Windows', 'C:\\temp\\wake.sock', 'win32'],
    ['a unix path on Windows', '/run/wake.sock', 'win32'],
    ['the pipe prefix alone', '\\\\.\\pipe\\', 'win32'],
  ] as const)('refuses %s', (_name, path, platform) => {
    expect(isSocketPath(path, platform)).toBe(false);
  });
});

describe('requests and replies', () => {
  it('reads what it writes', () => {
    for (const request of [
      { v: 1, op: 'check' },
      { v: 1, op: 'wake', mac: MAC },
    ] as const) {
      const line = encodeLine(request);
      expect(line.endsWith('\n')).toBe(true);
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(MAX_LINE_BYTES);
      expect(parseRequest(line.trimEnd())).toEqual(request);
    }
    expect(parseReply('{"v":1,"ok":true}')).toEqual({ v: 1, ok: true });
    expect(parseReply('{"v":1,"ok":false,"error":"no_network"}')).toMatchObject({ ok: false });
  });

  it.each([
    'junk',
    'null',
    '[]',
    '{"v":2,"op":"check"}',
    '{"v":1,"op":"stop"}',
    '{"v":1,"op":"check","extra":1}',
    `{"v":1,"op":"check","mac":"${MAC}"}`,
    '{"v":1,"op":"wake"}',
    '{"v":1,"op":"wake","mac":"00:11:22:AA:BB:CC"}',
    '{"v":1,"op":"wake","mac":"00-11-22-aa-bb-cc"}',
    '{"v":1,"op":"wake","mac":"00:00:00:00:00:00"}',
    '{"v":1,"op":"wake","mac":"01:11:22:aa:bb:cc"}',
    '{"v":1,"op":"wake","mac":"ff:ff:ff:ff:ff:ff"}',
    `{"v":1,"op":"wake","mac":"${MAC}","port":7}`,
  ])('is not a request: %s', (line) => {
    expect(parseRequest(line)).toBeUndefined();
  });

  it.each([
    '{"v":1}',
    '{"v":1,"ok":"true"}',
    '{"v":1,"ok":true,"woken":true}',
    '{"v":1,"ok":false}',
    '{"v":1,"ok":false,"error":"other"}',
  ])('is not a reply: %s', (line) => {
    expect(parseReply(line)).toBeUndefined();
  });
});

describe('lineReader', () => {
  it('joins chunks and ignores what follows the line', () => {
    const read = lineReader();
    expect(read(Buffer.from('{"v":'))).toBeNull();
    expect(read(Buffer.from('1}\nmore'))).toBe('{"v":1}');
  });

  it('takes a line of 200 bytes with its end, and no longer one', () => {
    expect(lineReader()(Buffer.from(`${'x'.repeat(199)}\n`))).toBe('x'.repeat(199));
    expect(lineReader()(Buffer.from(`${'x'.repeat(200)}\n`))).toBeUndefined();
    const read = lineReader();
    expect(read(Buffer.from('x'.repeat(199)))).toBeNull();
    expect(read(Buffer.from('x'))).toBeUndefined();
  });
});

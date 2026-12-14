import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import Docker from 'dockerode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildImage, followJsonLines, pullImage } from './build.js';
import { limitEngineResponses } from './response-limit.js';

/** Writes `line` until `total` bytes are out, without holding them in memory at once. */
function repeat(res: ServerResponse, total: number, line: string): void {
  const chunk = Buffer.from(line.repeat(Math.max(1, Math.floor(65536 / line.length))));
  let sent = 0;
  const pump = (): void => {
    while (sent < total) {
      sent += chunk.length;
      if (!res.write(chunk)) {
        res.once('drain', pump);
        return;
      }
    }
    res.end();
  };
  res.on('close', () => {
    sent = total;
  });
  pump();
}

let dir: string;
let socketPath: string;
let server: Server;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abox-build-stream-'));
  socketPath = join(dir, 'engine.sock');
  server = createServer((req, res) => {
    const url = req.url ?? '';
    req.resume();
    if (url.startsWith('/build') && url.includes('t=long')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      repeat(
        res,
        40 * 1024 * 1024,
        '{"stream":"step output line ...........................\\n"}\n',
      );
    } else if (url.startsWith('/build') && url.includes('t=noline')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"stream":"');
      repeat(res, 8 * 1024 * 1024, 'x');
    } else if (url.startsWith('/images/create')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        '{"status":"Pulling"}\nnot json\n{"error":"manifest unknown","errorDetail":{"message":"manifest unknown"}}\n',
      );
    } else {
      res.writeHead(404);
      res.end('{"message":"page not found"}');
    }
  });
  await new Promise<void>((r) => server.listen(socketPath, () => r()));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

const remote = (): Docker => {
  const d = new Docker({ socketPath });
  limitEngineResponses(d);
  return d;
};

describe('pull and build streams', () => {
  it('a long build stream is read line by line, without collecting it', async () => {
    let lines = 0;
    const before = process.memoryUsage().arrayBuffers + process.memoryUsage().heapUsed;
    await buildImage(remote(), Readable.from([Buffer.alloc(0)]), {
      tag: 'long',
      onProgress: () => lines++,
    });
    expect(lines).toBeGreaterThan(600_000);
    const after = process.memoryUsage().arrayBuffers + process.memoryUsage().heapUsed;
    expect(after - before).toBeLessThan(64 * 1024 * 1024);
  }, 120_000);

  it('a line without end is cut off with an error', async () => {
    await expect(
      buildImage(remote(), Readable.from([Buffer.alloc(0)]), { tag: 'noline' }),
    ).rejects.toMatchObject({
      code: 'backend_error',
      message: expect.stringContaining('longer than'),
    });
  }, 60_000);

  it('a pull reports the error event and skips lines that are not JSON', async () => {
    const seen: string[] = [];
    await expect(pullImage(remote(), 'x:1', (l) => seen.push(l))).rejects.toThrow(
      'manifest unknown',
    );
    expect(seen).toEqual(['pull x:1: Pulling']);
  });
});

describe('followJsonLines', () => {
  it('joins lines split across chunks, also inside a multi-byte character', async () => {
    const s = new PassThrough();
    const events: unknown[] = [];
    const done = followJsonLines(s, (e) => events.push(e));
    const text = Buffer.from('{"status":"ä"}\n{"stream":"b"}\n');
    s.write(text.subarray(0, 12));
    s.write(text.subarray(12, 20));
    s.end(text.subarray(20));
    await done;
    expect(events).toEqual([{ status: 'ä' }, { stream: 'b' }]);
  });

  it('rejects when the callback throws, and reads no further', async () => {
    const s = new PassThrough();
    const events: unknown[] = [];
    const done = followJsonLines(s, (e) => {
      events.push(e);
      throw new Error('callback broke');
    });
    s.write('{"stream":"a"}\n{"stream":"b"}\n');
    await expect(done).rejects.toThrow('callback broke');
    expect(events).toEqual([{ stream: 'a' }]);
  });

  it('counts the limit in characters and says so', async () => {
    const s = new PassThrough();
    const done = followJsonLines(s, () => undefined, 90);
    s.write(Buffer.from(`{"status":"${'ä'.repeat(80)}`)); // 91 characters, 171 bytes
    await expect(done).rejects.toThrow('longer than 90 characters');
  });
});

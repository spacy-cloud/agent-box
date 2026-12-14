import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Docker from 'dockerode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HostConnection } from '@abox/core';
import { createDockerProvider } from './provider.js';
import { limitEngineResponses } from './response-limit.js';

/** Writes `total` bytes of `fill` without holding them in memory at once. */
function endless(res: ServerResponse, total: number, fill = 'x'): void {
  const chunk = Buffer.alloc(64 * 1024, fill);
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

/** A fake engine on a unix socket: a small list, oversized answers and oversized errors. */
let dir: string;
let socketPath: string;
let server: Server;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abox-resp-limit-'));
  socketPath = join(dir, 'engine.sock');
  server = createServer((req, res) => {
    const url = req.url ?? '';
    if (url.startsWith('/containers/json')) {
      if (url.includes('huge')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('[');
        endless(res, 40 * 1024 * 1024, ' ');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ Id: 'abc', Names: ['/one'] }]));
    } else if (url.startsWith('/images/json')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('[');
      endless(res, 4 * 1024 * 1024, ' ');
    } else if (url.startsWith('/containers/missing/json')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'No such container: missing' }));
    } else if (url.startsWith('/containers/loud/json')) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      endless(res, 4 * 1024 * 1024);
    } else if (url.startsWith('/containers/abc/logs')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      endless(res, 2 * 1024 * 1024);
    } else {
      res.writeHead(404);
      res.end('{"message":"page not found"}');
    }
  });
  await new Promise<void>((r) => server.listen(socketPath, () => r()));
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  server.closeAllConnections();
  rmSync(dir, { recursive: true, force: true });
});

const limited = (maxResponse = 1024 * 1024, maxError = 1024): Docker => {
  const docker = new Docker({ socketPath });
  limitEngineResponses(docker, maxResponse, maxError);
  return docker;
};

describe('limitEngineResponses', () => {
  it('passes small JSON answers through unchanged', async () => {
    await expect(limited().listContainers()).resolves.toEqual([{ Id: 'abc', Names: ['/one'] }]);
  });

  it('refuses a JSON answer above the limit instead of buffering it', async () => {
    await expect(limited().listImages()).rejects.toMatchObject({ code: 'EABOXTOOLARGE' });
  });

  it('keeps the fields of engine errors that the error mapping reads', async () => {
    await expect(limited().getContainer('missing').inspect()).rejects.toMatchObject({
      statusCode: 404,
      json: { message: 'No such container: missing' },
      message: expect.stringContaining('No such container: missing'),
    });
  });

  it('reads at most the error limit of an oversized error body', async () => {
    const err = (await limited()
      .getContainer('loud')
      .inspect()
      .catch((e: unknown) => e)) as { statusCode?: number; message: string };
    expect(err.statusCode).toBe(500);
    expect(err.message.length).toBeLessThan(2048);
  });

  it('hands streams on unchanged', async () => {
    const stream = (await limited(1024).getContainer('abc').logs({
      follow: true,
      stdout: true,
    })) as NodeJS.ReadableStream;
    let size = 0;
    for await (const chunk of stream) size += (chunk as Buffer).length;
    expect(size).toBeGreaterThanOrEqual(2 * 1024 * 1024);
  });
});

describe('DockerProvider on a remote host', () => {
  it('limits engine answers for an ssh host, not for the local one', async () => {
    const remote: HostConnection = { host: 'srv', kind: 'ssh', engineSocket: socketPath };
    const local: HostConnection = { host: 'local', kind: 'local', engineSocket: socketPath };
    const engineOf = (h: HostConnection): Docker =>
      (createDockerProvider(h, { socketPath }) as unknown as { docker: Docker }).docker;
    // 40 MiB answer: above the default limit of 32 MiB.
    const huge = { all: true, filters: '{"huge":["1"]}' };
    await expect(engineOf(remote).listContainers(huge)).rejects.toMatchObject({
      code: 'EABOXTOOLARGE',
    });
    await expect(engineOf(local).listContainers(huge)).resolves.toBeDefined();
  }, 60_000);
});

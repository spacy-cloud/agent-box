import { IncomingMessage } from 'node:http';
import type Docker from 'dockerode';

/** Largest JSON answer read from a remote engine (container lists, inspect, image lists). */
export const MAX_ENGINE_RESPONSE = 32 * 1024 * 1024;
/** Largest error body read from a remote engine. */
export const MAX_ENGINE_ERROR = 64 * 1024;

type Callback = (err: unknown, result?: unknown) => void;
interface RequestContext {
  isStream?: boolean;
  hijack?: boolean;
  openStdin?: boolean;
  statusCodes?: Record<number, boolean | string>;
  [k: string]: unknown;
}
interface Modem {
  buildRequest: (options: unknown, context: RequestContext, data: unknown, cb: Callback) => void;
}

const ALL_STATUS: Record<number, true> = new Proxy({} as Record<number, true>, {
  get: () => true,
});

/**
 * Reads `res` up to `max` bytes. A longer body is destroyed; it is an error, or with
 * `truncate` the first `max` bytes are the result.
 */
function readLimited(res: IncomingMessage, max: number, truncate = false): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (err: unknown, buf?: Buffer): void => {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve(buf as Buffer);
    };
    res.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        if (truncate) chunks.push(chunk.subarray(0, chunk.length - (size - max)));
        res.destroy();
        if (truncate) return finish(undefined, Buffer.concat(chunks));
        finish(
          Object.assign(new Error(`engine response larger than ${max} bytes`), {
            code: 'EABOXTOOLARGE',
          }),
        );
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => finish(undefined, Buffer.concat(chunks)));
    res.on('error', (e) => finish(e));
    res.on('close', () =>
      finish(Object.assign(new Error('engine response ended early'), { code: 'ECONNRESET' })),
    );
  });
}

function parseJson(buf: Buffer): unknown {
  try {
    return JSON.parse(buf.toString());
  } catch {
    return buf;
  }
}

/** The error docker-modem builds for an unexpected status, with the same fields. */
function statusError(
  res: IncomingMessage,
  statusCodes: Record<number, boolean | string>,
  body: unknown,
): Error {
  const code = res.statusCode ?? 0;
  const reason = statusCodes[code];
  const cause =
    typeof body === 'object' && body !== null && !Buffer.isBuffer(body)
      ? ((body as { message?: unknown; error?: unknown }).message ??
        (body as { error?: unknown }).error ??
        JSON.stringify(body))
      : String(body);
  const err = new Error(
    `(HTTP code ${code}) ${typeof reason === 'string' ? reason : 'unexpected'} - ${String(cause)} `,
  ) as Error & { reason?: unknown; statusCode?: number; json?: unknown };
  err.reason = reason;
  err.statusCode = code;
  err.json = Buffer.isBuffer(body) ? null : body;
  return err;
}

/**
 * Bounds what the engine client reads into memory from an engine that is not trusted to be
 * well-behaved (a remote host over ssh). docker-modem buffers every non-stream answer and the
 * body of every error without a limit; here both go through `readLimited` instead. Streams
 * (logs, archives, exec, pull and build progress) are handed on unchanged: their readers apply
 * their own limits (pull and build: `followJsonLines` in build.ts, bounded per line).
 */
export function limitEngineResponses(
  docker: Docker,
  maxResponse = MAX_ENGINE_RESPONSE,
  maxError = MAX_ENGINE_ERROR,
): void {
  const modem = (docker as unknown as { modem: Modem }).modem;
  const original = modem.buildRequest.bind(modem);
  modem.buildRequest = (options, context, data, callback) => {
    const statusCodes = context.statusCodes ?? {};
    const wantsStream = context.isStream === true;
    const wrapped: RequestContext = { ...context, isStream: true, statusCodes: ALL_STATUS };
    original(options, wrapped, data, (err, result) => {
      if (err) return callback(err, null);
      const res =
        result instanceof IncomingMessage
          ? result
          : (result as { res?: unknown } | undefined)?.res instanceof IncomingMessage
            ? (result as { res: IncomingMessage }).res
            : undefined;
      if (!res) return callback(null, result); // upgraded connection (exec/attach)
      if (statusCodes[res.statusCode ?? 0] !== true) {
        readLimited(res, maxError, true).then(
          (buf) => callback(statusError(res, statusCodes, parseJson(buf)), null),
          (e: unknown) => callback(e, null),
        );
        return;
      }
      if (wantsStream) return callback(null, result);
      readLimited(res, maxResponse).then(
        (buf) => callback(null, parseJson(buf)),
        (e: unknown) => callback(e, null),
      );
    });
  };
}

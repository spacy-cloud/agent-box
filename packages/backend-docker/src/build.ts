import { StringDecoder } from 'node:string_decoder';
import type { Readable } from 'node:stream';
import type Docker from 'dockerode';
import { AboxError } from '@abox/core';

/** Longest progress line kept in memory, in characters (an engine that never sends a newline is cut off). */
export const MAX_PROGRESS_LINE = 1024 * 1024;

interface BuildEvent {
  stream?: string;
  status?: string;
  error?: string;
  errorDetail?: { message?: string };
  aux?: { ID?: string };
}

/**
 * Reads the JSON lines of a pull or build stream and hands each event on. Unlike docker-modem's
 * `followProgress` it keeps no list of all events and no unbounded partial line: memory stays
 * bounded however much an engine (possibly a remote one) sends. A line that is not JSON is
 * skipped; one longer than `maxLine` ends the stream with an error.
 */
export function followJsonLines(
  stream: NodeJS.ReadableStream,
  onEvent: (event: BuildEvent) => void,
  maxLine = MAX_PROGRESS_LINE,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder('utf8');
    let partial = '';
    let done = false;
    const finish = (err?: Error): void => {
      if (done) return;
      done = true;
      if (err) {
        (stream as { destroy?: () => void }).destroy?.();
        reject(err);
      } else resolve();
    };
    const handle = (line: string): void => {
      const text = line.trim();
      if (text === '') return;
      let ev: unknown;
      try {
        ev = JSON.parse(text);
      } catch {
        return;
      }
      if (typeof ev === 'object' && ev !== null) onEvent(ev as BuildEvent);
    };
    // an exception in `onEvent` rejects the promise instead of escaping the stream's handler
    stream.on('data', (chunk: Buffer | string) => {
      if (done) return;
      try {
        partial += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        let i: number;
        while (!done && (i = partial.indexOf('\n')) >= 0) {
          handle(partial.slice(0, i));
          partial = partial.slice(i + 1);
        }
        if (partial.length > maxLine) {
          finish(new Error(`engine progress line longer than ${maxLine} characters`));
        }
      } catch (e) {
        finish(e instanceof Error ? e : new Error(String(e)));
      }
    });
    stream.on('end', () => {
      if (done) return;
      try {
        handle(partial + decoder.end());
        finish();
      } catch (e) {
        finish(e instanceof Error ? e : new Error(String(e)));
      }
    });
    stream.on('error', (e: Error) => finish(e));
    stream.on('close', () => finish(new Error('engine progress stream ended early')));
  });
}

/** Pull an image reference, forwarding progress lines. */
export async function pullImage(
  docker: Docker,
  ref: string,
  onProgress?: (line: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const stream = (await docker.pull(
    ref,
    signal ? { abortSignal: signal } : {},
  )) as unknown as NodeJS.ReadableStream;
  let last = '';
  let failure: string | undefined;
  await followJsonLines(stream, (ev) => {
    if (ev.error) failure = ev.errorDetail?.message ?? ev.error;
    if (!onProgress || !ev.status) return;
    const line = `pull ${ref}: ${ev.status}`;
    if (line !== last) onProgress(line);
    last = line;
  });
  if (failure !== undefined) throw Object.assign(new Error(failure), { statusCode: 404 });
}

/**
 * Build an image from a tar build context with the classic `/build` endpoint (works on Docker and
 * Podman). Rejects with `backend_error` carrying the tail of the build log on failure.
 */
export async function buildImage(
  docker: Docker,
  context: Readable | NodeJS.ReadableStream,
  opts: {
    tag: string;
    labels?: Record<string, string>;
    dockerfile?: string;
    nocache?: boolean;
    onProgress?: (line: string) => void;
    signal?: AbortSignal;
  },
): Promise<void> {
  const stream = (await docker.buildImage(
    context as Readable,
    {
      t: opts.tag,
      rm: true,
      forcerm: true,
      ...(opts.dockerfile ? { dockerfile: opts.dockerfile } : {}),
      ...(opts.labels ? { labels: opts.labels } : {}),
      ...(opts.nocache ? { nocache: true } : {}),
      ...(opts.signal ? { abortSignal: opts.signal } : {}),
    } as Docker.ImageBuildOptions,
  )) as unknown as NodeJS.ReadableStream;

  const tail: string[] = [];
  let failure: string | undefined;
  const push = (text: string): void => {
    for (const raw of text.split('\n')) {
      const line = raw.trimEnd();
      if (line === '') continue;
      tail.push(line);
      if (tail.length > 40) tail.shift();
      opts.onProgress?.(line);
    }
  };
  let err: Error | undefined;
  try {
    await followJsonLines(stream, (ev) => {
      if (ev.stream) push(ev.stream);
      else if (ev.error) {
        failure = ev.errorDetail?.message ?? ev.error;
        push(`ERROR: ${ev.error}`);
      } else if (ev.status) push(ev.status);
    });
  } catch (e) {
    err = e instanceof Error ? e : new Error(String(e));
  }
  if (err || failure !== undefined) {
    const msg = failure ?? err?.message ?? 'unknown error';
    throw new AboxError('backend_error', `Image build failed: ${msg}`, {
      details: { tag: opts.tag, log: tail.join('\n') },
      hint: 'See details.log for the end of the build output.',
      ...(err ? { cause: err } : {}),
    });
  }
}

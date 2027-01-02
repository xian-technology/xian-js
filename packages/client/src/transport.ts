import { asRecord } from "./rpc-response.js";
import { ResponseTooLargeError, TransportError } from "./errors.js";

/**
 * Default cap on an RPC/HTTP response body. A hostile node must not make the
 * SDK buffer an unbounded body; 32 MiB leaves room for the largest legitimate
 * answer (a full 8 MiB block is about 10.7 MiB of base64 in /block).
 */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** Private RPC reads and writes must stay on the selected endpoint and out of browser sessions. */
export const PRIVATE_RPC = Object.freeze({
  redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
} as const);

/**
 * Combine a caller-provided AbortSignal with a timeout-backed internal
 * signal so either one triggering aborts the underlying fetch. We prefer
 * AbortSignal.any when available; on older runtimes we stitch them
 * together manually.
 */
export function mergeAbortSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined
): AbortSignal | undefined {
  return combineAbortSignals(a, b).signal;
}

interface CombinedSignal {
  signal?: AbortSignal;
  cleanup?(): void;
}

function combineAbortSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): CombinedSignal {
  if (!a) return { signal: b };
  if (!b) return { signal: a };
  const anyFn = (AbortSignal as unknown as {
    any?: (signals: AbortSignal[]) => AbortSignal;
  }).any;
  return typeof anyFn === "function"
    ? { signal: anyFn([a, b]) }
    : fallbackAbortSignals(a, b);
}

function fallbackAbortSignals(a: AbortSignal, b: AbortSignal): CombinedSignal {
  const controller = new AbortController();
  const cleanup = () => {
    a.removeEventListener("abort", abort);
    b.removeEventListener("abort", abort);
  };
  const abort = () => {
    controller.abort(a.aborted ? a.reason : b.reason);
    cleanup();
  };
  if (a.aborted || b.aborted) {
    abort();
  } else {
    a.addEventListener("abort", abort);
    b.addEventListener("abort", abort);
  }
  return { signal: controller.signal, cleanup };
}

interface RequestDeadlineOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  url: string;
  label: string;
}

/** Keep the HTTP deadline active through response-body consumption. */
export async function withRequestDeadline<T>(
  operation: (signal: AbortSignal | undefined) => Promise<T>,
  options: RequestDeadlineOptions
): Promise<T> {
  const controller = options.timeoutMs > 0 ? new AbortController() : undefined;
  const combined = combineAbortSignals(options.signal, controller?.signal);
  const timer = controller
    ? setTimeout(() => controller.abort(), options.timeoutMs)
    : undefined;
  try {
    return await operation(combined.signal);
  } catch (error) {
    if (deadlineExpired(options.signal, controller?.signal)) {
      throw new TransportError(
        `${options.label} timed out after ${options.timeoutMs}ms for ${options.url}`,
        { cause: error }
      );
    }
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    combined.cleanup?.();
  }
}

function deadlineExpired(caller: AbortSignal | undefined, timer: AbortSignal | undefined): boolean {
  return !caller?.aborted && Boolean(timer?.aborted);
}

export async function fetchResponse(
  fetchFn: typeof fetch, url: string, init: RequestInit
): Promise<Response> {
  try {
    return await fetchFn(url, init);
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new TransportError(`request failed for ${url}`, { cause: error });
  }
}

/**
 * Read a JSON-RPC error from an HTTP error response, including the node's
 * HTTP 503 response when the submission queue is full.
 */
export async function readRpcErrorAnswer(
  response: Response, url: string, limit: number = MAX_RESPONSE_BYTES
): Promise<Record<string, unknown> | undefined> {
  try {
    const body = await readJsonResponse(response, url, undefined, limit);
    asRecord(body.error);
    return body;
  } catch (error) {
    if (error instanceof ResponseTooLargeError) throw error;
    return undefined;
  }
}

/**
 * Read a response body, refusing it as soon as it passes `limit` bytes: a
 * declared Content-Length over the limit before reading, a chunked or
 * undeclared body by cancelling the stream at the limit.
 */
export async function readLimitedBody(
  response: Response, url: string, limit: number
): Promise<Uint8Array> {
  // Number(null) is 0: a missing length never trips the early check.
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new ResponseTooLargeError(limit, url);
  }
  if (!response.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new ResponseTooLargeError(limit, url);
    }
    chunks.push(next.value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const part of chunks) {
    body.set(part, offset);
    offset += part.byteLength;
  }
  return body;
}

export async function readJsonResponse(
  response: Response, url: string, signal: AbortSignal | undefined, limit: number = MAX_RESPONSE_BYTES
): Promise<Record<string, unknown>> {
  try {
    return asRecord(JSON.parse(new TextDecoder().decode(await readLimitedBody(response, url, limit))));
  } catch (error) {
    if (signal?.aborted || error instanceof ResponseTooLargeError) throw error;
    throw new TransportError(`invalid JSON response from ${url}`, { cause: error });
  }
}

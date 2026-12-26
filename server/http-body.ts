/** Incremental UTF-8 reader that enforces byte limits on both Content-Length and chunked streams. */
export class BodyTooLargeError extends Error {
  constructor() {
    super('Request body too large');
    this.name = 'BodyTooLargeError';
  }
}

export async function readTextBody(request: Request, maxBytes: number): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('Invalid body size limit');
  }

  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) throw new BodyTooLargeError();
    const declaredLength = Number(contentLength);
    if (!Number.isSafeInteger(declaredLength) || declaredLength < 0 || declaredLength > maxBytes) {
      throw new BodyTooLargeError();
    }
  }
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new BodyTooLargeError();
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** H11: streaming cap that also covers chunked bodies with no
 *  Content-Length. Exceeding the cap errors the stream, so formData()/
 *  json() downstream fail instead of buffering unbounded bytes. */
export function capBodyStream(body: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  let seen = 0;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > maxBytes) {
        controller.error(new BodyTooLargeError());
        return;
      }
      controller.enqueue(chunk);
    },
  }));
}

export function withBodyCap(request: Request, maxBytes: number): Request {
  if (!request.body) return request;
  return new Request(request, {
    body: capBodyStream(request.body, maxBytes),
    // @ts-expect-error duplex is required by fetch spec for stream bodies
    duplex: 'half',
  });
}

export function bodyCapForPath(pathname: string): number {
  if (/^\/api\/panel\/[^/]+\/file-upload\/?$/.test(pathname)) return 65 * 1024 * 1024;
  /* .micasnap preview/import stream the raw file to disk; cap matches
     MICAHOST_SNAP_MAX_BYTES in server/micasnap.ts (default 4 GiB).
     Preview was missing here, so previews over the 2 MiB default cap
     failed before reaching the handler. */
  if (/^\/api\/panel\/[^/]+\/snap-(import|preview)\/?$/.test(pathname)) {
    const raw = Number(process.env.MICAHOST_SNAP_MAX_BYTES ?? Number.NaN);
    return Number.isFinite(raw) && raw > 0
      ? Math.min(64 * 1024 ** 3, Math.max(1024 * 1024, Math.trunc(raw)))
      : 4 * 1024 ** 3;
  }
  /* World .zip preview/import stream the raw file to disk; cap matches
     MICAHOST_WORLD_IMPORT_MAX_BYTES in server/world-import.ts. */
  if (/^\/api\/panel\/[^/]+\/world-(import|preview)\/?$/.test(pathname)) {
    const raw = Number(process.env.MICAHOST_WORLD_IMPORT_MAX_BYTES ?? Number.NaN);
    return Number.isFinite(raw) && raw > 0
      ? Math.min(64 * 1024 ** 3, Math.max(1024 * 1024, Math.trunc(raw)))
      : 4 * 1024 ** 3;
  }
  if (pathname.startsWith('/admin')) return 52 * 1024 * 1024;
  return 2 * 1024 * 1024;
}

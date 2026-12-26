import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const model = 'baai/bge-m3';
const endpoint = 'https://openrouter.ai/api/v1/embeddings';
const failed = (status: number) => new Response(null, { status });

// Isolate the upstream client for offline tests. Never derive the endpoint from a request.
interface Client {
  post: (url: string, init: RequestInit) => Promise<Response>;
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
}

async function parseResponse(response: Response) {
  if (!response.body) throw new Error('Empty response');
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > 1024 * 1024) throw new Error('Oversized response');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function makeSender(key: string, client: Client, mode: 'paced' | 'bulk', metrics: { requests: number }) {
  let next = 0;
  async function send(input: string[], signal: AbortSignal): Promise<number[][]> {
    signal.throwIfAborted();
    const remaining = Math.ceil(next - performance.now());
    if (remaining > 0) await client.wait(remaining, signal);
    signal.throwIfAborted();
    next = mode === "paced" ? performance.now() + 2000 : 0;
    metrics.requests++;
    const response = await client.post(endpoint, {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input, encoding_format: 'float' }),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 429 && input.length > 1) {
        const retry = response.headers.get('retry-after');
        const delay = retry === null ? 1000 : /^\d+$/.test(retry)
          ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
        if (delay > 25000) throw new Error('Rate limited');
        next = Math.max(next, performance.now() + (Number.isFinite(delay) ? delay : 1000));
        const mid = Math.ceil(input.length / 2);
        return [...await send(input.slice(0, mid), signal), ...await send(input.slice(mid), signal)];
      }
      throw new Error('Upstream rejection');
    }
    const body = await parseResponse(response);
    // OpenRouter can return provider-specific labels. QMD gets the fixed request model.
    if (![model, 'parasail-bge-m3'].includes(body?.model)) {
      const label = typeof body?.model === 'string' && /^[a-zA-Z0-9._:/-]{1,128}$/.test(body.model)
        ? body.model : '<missing-or-invalid>';
      console.warn('[bge] unexpected OpenRouter model label:', label);
    }
    if (!Array.isArray(body?.data) || body.data.length !== input.length)
      throw new Error('Invalid BGE response');
    const ordered = body.data.sort((a: any, b: any) => a.index - b.index);
    return ordered.map(({ index, embedding }: any, i: number) => {
      if (index !== i || !Array.isArray(embedding) || embedding.length !== 1024 ||
          !embedding.every(x => Number.isFinite(x) && Number.isFinite(Math.fround(x))) ||
          !embedding.some(x => Math.fround(x) !== 0))
        throw new Error('Invalid BGE row');
      return embedding;
    });
  }

  return send;
}

// QMD 2.9 remote-openai models embed the unmodified query.
export async function embedBgeQuery(query: string, signal: AbortSignal, key: string, client: Client = {
  post: (url, init) => fetch(url, init),
  wait: (ms, signal) => sleep(ms, undefined, { signal }),
}) {
  if (!key || !/^[!-~]+$/.test(key) || !query.trim() || Buffer.byteLength(query) > 65536)
    throw new Error('Invalid BGE query configuration');
  const send = makeSender(key, client, 'bulk', { requests: 0 });
  const [vector] = await send([query], signal);
  signal.throwIfAborted();
  return vector!;
}

/** One owner per fixed port. QMD includes this endpoint in its vector-space id.
 * Keep SDK batches small: its outer HTTP timeout is 30s including queue time.
 * The upstream key must not be passed to QMD; give it only the local token.
 */
export async function startBgeTransport(key: string, port: number, client: Client = {
  post: (url, init) => fetch(url, init),
  wait: (ms, signal) => sleep(ms, undefined, { signal }),
}, mode: "paced" | "bulk" = "paced") {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !key || !/^[!-~]+$/.test(key))
    throw new Error('Invalid BGE transport configuration');

  const token = randomBytes(32).toString('hex');
  const metrics = { requests: 0 };
  const stop = new AbortController();
  const batchSize = mode === "bulk" ? 16 : 4;

  let queue = Promise.resolve();
  let pending = 0;

  const send = makeSender(key, client, mode, metrics);
  const server = Bun.serve({
    hostname: '127.0.0.1', port, reusePort: false, idleTimeout: 35,
    maxRequestBodySize: 2 * 1024 * 1024,
    error: () => failed(500),
    async fetch(req) {
      if (req.headers.get('authorization') !== 'Bearer ' + token) return failed(401);
      if (req.method !== 'POST' || new URL(req.url).pathname !== '/v1/embeddings')
        return failed(404);
      if (pending >= 8) return failed(429);
      pending++;
      try {
        const signal = AbortSignal.any([req.signal, stop.signal, AbortSignal.timeout(28_000)]);
        const body = await req.json().catch(() => null);
        const input = body?.input;
        if (body?.model !== model || (body.dimensions !== undefined && body.dimensions !== 1024) ||
            !Array.isArray(input) || !input.length || input.length > 64 ||
            !input.every(x => typeof x === 'string' && x.length && Buffer.byteLength(x) <= 65536))
          return failed(400);
        const job = queue.then(async () => {
          const vectors: number[][] = [];
          for (let i = 0; i < input.length; i += batchSize)
            vectors.push(...await send(input.slice(i, i + batchSize), signal));
          signal.throwIfAborted();
          return vectors;
        });
        queue = job.then(() => {}, () => {});
        const vectors = await job;
        return Response.json({ model, data: vectors.map((embedding, index) => ({ index, embedding })) });
      } catch {
        return failed(502);
      } finally {
        pending--;
      }
    },
  });
  return {
    token, metrics, baseUrl: 'http://127.0.0.1:' + port + '/v1',
    close() { stop.abort(); server.stop(true); },
  };
}

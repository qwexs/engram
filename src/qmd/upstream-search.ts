// Structural subset of @tobilu/qmd 2.9.0. No query expansion or local model.
interface Candidate {
  filepath: string;
  collectionName: string;
  title: string;
  body?: string;
  chunkPos?: number;
  score?: number;
}
export interface SearchStore {
  searchLex(q: string, opts: { collection: string[]; limit: number }): Promise<Candidate[]>;
  searchVector(q: string, opts: { collection: string[]; limit: number; signal: AbortSignal }): Promise<Candidate[]>;
}

import { setTimeout as sleep } from 'node:timers/promises';

function retryDelay(header: string | null, attempt: number): number {
  const hint = header?.trim();
  const delay = !hint ? NaN : /^\d+$/.test(hint)
    ? Number(hint) * 1000 : Date.parse(hint) - Date.now();
  if (Number.isNaN(delay)) return 2000 * 2 ** attempt;
  // Never let an overflowing timer turn a long server cooldown into an immediate retry.
  if (delay > 2_147_483_647) throw new Error('Retry exceeds timer range');
  return Math.max(0, delay);
}

const model = 'jina-reranker-v2-base-multilingual';
export async function hybridSearch(
  store: SearchStore, query: string, collections: string[], allowed: string[], key: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
  options: { mode?: 'query' | 'search' | 'vsearch'; limit?: number; signal?: AbortSignal } = {},
) {
  if (!Array.isArray(collections) || !Array.isArray(allowed) || !collections.length ||
      collections.some(c => typeof c !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(c) || !allowed.includes(c))) {
    throw new Error('Invalid or forbidden QMD scope');
  }
  const { mode = 'query', limit = 10, signal } = options;
  signal?.throwIfAborted();
  if (!query.trim() || (mode === 'query' && !key?.trim())) throw new Error('Missing query or Jina credential');
  const scope = new Set(collections);
  const hits = new Map<string, { filepath: string; collectionName: string; title: string; text: string; line: number; score: number }>();
  function add(rows: Candidate[]) {
    for (const row of rows) {
      const prefix = 'qmd://' + row.collectionName + '/';
      if (!scope.has(row.collectionName) || !row.filepath.startsWith(prefix) ||
          row.filepath.slice(prefix.length).split('/').some(s => !s || s === '.' || s === '..') ||
          typeof row.title !== 'string' || typeof row.body !== 'string') {
        throw new Error('Invalid or out-of-scope QMD result');
      }
      const start = row.chunkPos ?? 0;
      if (!Number.isSafeInteger(start) || start < 0) throw new Error('Invalid QMD chunk');
      const text = row.title.slice(0, 256) + '\n' + row.body.slice(start, start + 3600);
      if (mode !== 'query' && !Number.isFinite(row.score)) throw new Error('Invalid SDK score');
      const line = row.body.slice(0, start).split('\n').length;
      hits.set(row.filepath, { filepath: row.filepath, collectionName: row.collectionName, title: row.title, text, line, score: row.score ?? 0 });
    }
  }
  // Prefer the matching vector chunk for candidates also returned by BM25.
  if (mode !== 'vsearch') add(await store.searchLex(query, { collection: [...scope], limit }));
  signal?.throwIfAborted();
  if (mode !== 'search') add(await store.searchVector(query, {
    collection: [...scope], limit, signal: signal ?? AbortSignal.timeout(45000),
  }));
  signal?.throwIfAborted();
  const candidates = [...hits.values()];
  if (mode !== 'query') return candidates;
  if (!candidates.length) return [];
  const documents = candidates.map(hit => hit.text);
  try {
    const deadline = signal ?? AbortSignal.timeout(30000);
    const init: RequestInit = {
      method: 'POST', redirect: 'error', signal: deadline,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, query, documents, top_n: documents.length }),
    };
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      deadline.throwIfAborted();
      response = await request('https://api.jina.ai/v1/rerank', init);
      if (response.status !== 429) break;
      await response.body?.cancel();
      if (attempt === 2) throw new Error('Jina retry limit');
      await sleep(retryDelay(response.headers.get('retry-after'), attempt), undefined, { signal: deadline });
    }
    if (!response.ok) throw new Error();
    const data = await response.json() as { results: { index: number; relevance_score: number }[] };
    if (!Array.isArray(data.results) || data.results.length !== documents.length) throw new Error();
    const seen = new Set<number>();
    return data.results.map(({ index, relevance_score: score }) => {
      if (!Number.isInteger(index) || !candidates[index] || seen.has(index) ||
          !Number.isFinite(score) || score < 0 || score > 1) throw new Error();
      seen.add(index);
      return { ...candidates[index]!, score };
    }).sort((a, b) => b.score - a.score);
  } catch {
    throw new Error('Jina reranking failed or returned invalid results');
  }
}

import { expect, test } from 'bun:test';
import { hybridSearch } from './upstream-search';

const hit = { filepath: 'qmd://a/doc.md', collectionName: 'a', title: 'A', body: '12345' };
const other = { ...hit, filepath: 'qmd://b/doc.md', collectionName: 'b' };
const store = {
  async searchLex() { return [hit]; },
  async searchVector() { return [{ ...hit, chunkPos: 2 }, other]; },
};
const run = (results: unknown) => hybridSearch(store, 'q', ['a','b'], ['a','b'], 'fake',
  async () => Response.json({ results }));
test('deduplicates across sources, uses scoped vector chunk and Jina order', async () => {
  const scope = ['a','b'];
  let payload: any;
  const rows = await hybridSearch(store, 'q', scope, scope, 'fake', async (_, init) => {
    payload = JSON.parse(String(init.body));
    return Response.json({ results: [{ index: 0, relevance_score: .1 }, { index: 1, relevance_score: .9 }] });
  });
  expect(payload.documents).toEqual(['A\n345','A\n12345']);
  expect(rows.map(r => r.filepath)).toEqual([other.filepath, hit.filepath]);
});
test('rejects unauthorized and empty scopes before retrieval', async () => {
  let calls = 0;
  for (const scope of [[], ['a','b'], ['a/..']]) {
    await expect(hybridSearch({ ...store, async searchLex() { calls++; return []; } },
      'q',scope,['a'],'fake')).rejects.toThrow('scope');
  }
  expect(calls).toBe(0);
});
test('rejects unauthorized SDK results before reranking', async () => {
  let calls = 0;
  for (const row of [other, { ...hit, filepath: other.filepath }]) {
    await expect(hybridSearch({ ...store, async searchVector() { return [row]; } },
      'q',['a'],['a'],'fake',async () => { calls++; return Response.json({}); })).rejects.toThrow('scope');
  }
  expect(calls).toBe(0);
});
test('rejects incomplete, repeated, out-of-range and nonnumeric scores', async () => {
  const first = { index: 0, relevance_score: .1 };
  for (const second of [first, { ...first, index: 2 }, { index: 1, relevance_score: '1' }]) {
    await expect(run([first,second])).rejects.toThrow('Jina');
  }
  await expect(run([first])).rejects.toThrow('Jina');
});

test('Jina retries 429 with the same payload and deadline, accepting seconds and HTTP dates', async () => {
  const bodies = new Set(), signals = new Set();
  const hints = ['0', new Date(0).toUTCString()];
  let calls = 0;
  const rows = await hybridSearch(store, 'q', ['a','b'], ['a','b'], 'fake', async (_, init) => {
    bodies.add(init.body);
    signals.add(init.signal);
    const hint = hints[calls++];
    return hint ? new Response(null, {status:429, headers:{'Retry-After':hint}})
      : Response.json({results:[{index:1,relevance_score:.9},{index:0,relevance_score:.1}]});
  });
  expect([calls, bodies.size, signals.size]).toEqual([3,1,1]);
  expect(rows[0].filepath).toBe(other.filepath);
});

test('Jina bounds throttled attempts and never retries authentication errors', async () => {
  for (const status of [429,401]) {
    let calls = 0;
    await expect(hybridSearch(store,'q',['a','b'],['a','b'],'fake',async () => {
      calls++;
      return new Response(null,{status,headers:{'Retry-After':'0'}});
    })).rejects.toThrow('Jina');
    expect(calls).toBe(status === 429 ? 3 : 1);
  }
});

test('Jina cooldown and fallback backoff respect cancellation', async () => {
  for (const headers of [new Headers(),new Headers({'Retry-After':'60'})]) {
    let calls = 0;
    await expect(hybridSearch(store,'q',['a','b'],['a','b'],'fake',async () => {
      calls++;
      return new Response(null,{status:429,headers});
    },{signal:AbortSignal.timeout(25)})).rejects.toThrow('Jina');
    expect(calls).toBe(1);
  }
});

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

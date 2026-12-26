import { embedBgeQuery } from './bge-transport.ts';
import type { SearchStore } from './upstream-search.ts';

type Internal = {
  searchVec(query: string, model: string, limit: number, collections: string[],
    session: undefined, vector: number[]): ReturnType<SearchStore['searchVector']>;
};

// Pinned QMD 2.9.0. Only called after Engram authorizes the exact set of collections.
export function directReader(store: Pick<SearchStore,'searchLex'> & { dbPath: string; internal: Internal },
  model: string, key: string, embed = embedBgeQuery): SearchStore & { dbPath: string } {
  if (!/^remote-openai:[a-f0-9]{64}$/.test(model) || typeof store.internal.searchVec !== 'function')
    throw Error('Unsupported QMD vector binding');
  return {
    dbPath: store.dbPath,
    searchLex: store.searchLex.bind(store),
    async searchVector(query, { collection, limit, signal }) {
      if (!collection.length) throw Error('Missing collection scope');
      const vector = await embed(query, signal, key);
      signal.throwIfAborted();
      return store.internal.searchVec(query, model, limit, collection, undefined, vector);
    },
  };
}

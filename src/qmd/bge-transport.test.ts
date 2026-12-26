import { test, expect } from 'bun:test';
import { startBgeTransport } from './bge-transport.ts';

const model = 'baai/bge-m3';
function response(input: string[]) {
  return { model: 'parasail-bge-m3', data: input.map((x, index) => ({
    index, embedding: Array(1024).fill(Number(x)),
  })).reverse() };
}

async function fixture(fn: (input: string[]) => Response, run: (call: any, waits: number[], port: number) => Promise<void>) {
  const temp = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const port = temp.port!;
  await temp.stop(true);
  const waits: number[] = [];
  const t = await startBgeTransport('synthetic', port, {
    post: async (_, init) => fn(JSON.parse(String(init.body)).input),
    wait: async ms => { waits.push(ms); },
  });
  try {
    await run((input: string[], token = t.token) => fetch(t.baseUrl + '/embeddings', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({ model, input }),
    }), waits, port);
  } finally { t.close(); }
}

test('fails closed on missing credentials, port conflict and invalid scope', async () => {
  await expect(startBgeTransport('synthetic', 0)).rejects.toThrow();
  let count = 0;
  await fixture(() => { count++; return new Response(); }, async (call, _, port) => {
    await expect(startBgeTransport('synthetic', port)).rejects.toThrow();
    expect((await call(['1'], 'bad')).status).toBe(401);
    expect((await call([])).status).toBe(400);
    expect(count).toBe(0);
  });
});

test('serializes, splits 429 and restores output order under known alias', async () => {
  const batches: string[][] = [];
  await fixture(input => {
    batches.push(input);
    return input.length > 2 ? new Response(null, { status: 429 }) : Response.json(response(input));
  }, async (call, waits) => {
    const body = await (await call(['1','2','3','4','5'])).json();
    expect(body.model).toBe(model);
    expect(body.data.map((x: any) => x.embedding[0])).toEqual([1,2,3,4,5]);
    expect(batches.map(b => b.length)).toEqual([4,2,2,1]);
    expect(waits.length).toBe(3);
  });
});

test('normalizes unknown and absent model labels without retries', async () => {
  let calls = 0;
  await fixture(input => Response.json({ ...response(input), model: ++calls === 1 ? 'other' : undefined }),
    async call => {
      for (const value of ['1', '2']) {
        const result = await call([value]);
        expect(result.status).toBe(200);
        const body = await result.json();
        expect(body.model).toBe(model);
        expect(body.data[0].embedding[0]).toBe(Number(value));
      }
      expect(calls).toBe(2);
    });
});

test('rejects wrong counts, wrong dimensions, duplicate indices and terminal 429; queue recovers', async () => {
  let n = 0;
  await fixture(input => {
    const body = response(input);
    switch (++n) {
      case 1: body.data.pop(); break;
      case 2: body.data[0].embedding.pop(); break;
      case 3: body.data[0].index = 0; break;
      case 4: return new Response('private failure', { status: 429 });
    }
    return Response.json(body);
  }, async call => {
    for (const input of [['1'], ['1'], ['1','2'], ['1']]) {
      const result = await call(input);
      expect(result.status).toBe(502);
      expect(await result.text()).toBe('');
    }
    expect((await call(['2'])).status).toBe(200);
  });
});

test('bulk mode packs 16 inputs, waits only on provider throttling', async () => {
  const temp = Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response()});
  const port = temp.port!;
  await temp.stop(true);
  const sizes:number[] = [], delays:number[] = [];
  const t = await startBgeTransport('synthetic', port, {
    async post(_,init) {
      const { input } = JSON.parse(String(init.body));
      sizes.push(input.length);
      return sizes.length === 2 ? new Response(null,{status:429,headers:{'retry-after':'3'}})
        : Response.json(response(input));
    },
    async wait(ms) { delays.push(ms); }
  }, 'bulk');
  try {
    const input = Array.from({length:34},(_,i)=>String(i+1));
    const r = await fetch(t.baseUrl+'/embeddings',{method:'POST',headers:{Authorization:'Bearer '+t.token},
      body:JSON.stringify({model,input})});
    expect((await r.json()).data.map((v:any)=>v.embedding[0])).toEqual(input.map(Number));
    expect(sizes).toEqual([16,16,8,8,2]);
    expect(delays.length).toBe(1);
    expect(delays[0]).toBeGreaterThan(2900);
  } finally { t.close(); }
});

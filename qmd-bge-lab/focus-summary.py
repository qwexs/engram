"""Read the JSON lines from focus-bench.ts on stdin."""
import json, math, sys, statistics
rows = [json.loads(line) for line in sys.stdin]
assert len(rows) == 150
print("scope mode p50_ms p95_ms exact paraphrase mean_cpu_ms max_rss_MiB requests")
for size in [10, 30, 50, 100, 200, None]:
    for mode in 'ABC':
        group = [r for r in rows if r['mode'] == mode and size in (None, r['size'])]
        assert len({(r['size'],r['k']) for r in group}) == len(group) == (10 if size else 50)
        times = sorted(r['ms'] for r in group)
        print(size or 'all', mode, statistics.median(times), times[math.ceil(.95*len(times))-1],
              *(sum(r['hit'] for r in group if r['k'] % 2 == i) for i in [0,1]),
              round(statistics.mean(r['cpuMs'] for r in group),1),
              round(max(r['rss'] for r in group)/1024,1), sum(r['calls'] for r in group))

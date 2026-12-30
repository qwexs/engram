/** Independent maintenance reader. No scheduler access or worker launch. */
export function fleetFreshness(manifest:any, pass:any, now=Date.now(), maxAgeMs=30*60_000):string[] {
  const expected=manifest?.workspaces?.map((w:any)=>w.id);
  if (!Array.isArray(expected)||!expected.length||new Set(expected).size!==expected.length
    ||expected.some(id=>typeof id!=="string"||!id)||!manifest.schedulerId
    ||pass?.schema!=="engram.fleet-pass.v1"||pass.schedulerId!==manifest.schedulerId
    ||!Array.isArray(pass.results)) return ["WD-FLEET-INVALID"];
  const problems:string[]=[];
  const age=now-Date.parse(pass.at);
  if(!Number.isFinite(age)||age<0||age>maxAgeMs)problems.push("WD-FLEET-STALE");
  if(pass.results.length!==expected.length||new Set(pass.results.map((r:any)=>r?.workspaceId)).size!==expected.length
    ||pass.results.some((r:any)=>!expected.includes(r?.workspaceId)))problems.push("WD-FLEET-INCOMPLETE");
  if(pass.status!=="ok"||pass.results.some((r:any)=>r?.exitCode!==0||r.timedOut!==false||r.semanticStatus!=="ok"))
    problems.push("WD-FLEET-UNHEALTHY");
  return problems;
}

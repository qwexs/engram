/** Scheduling only. Never substitutes for resolver and policy checks at write time.
 * Only an unbound family group can be parked for this pass. No persisted cache. */
export function familyQmdBlocked(workspaceId: string, key: string,
  bindings: readonly {runtimeSessionKey:string}[], probe:()=>unknown): boolean {
  if (!key.startsWith("agent:" + workspaceId + ":telegram:group:")
    || bindings.some(b=>b.runtimeSessionKey===key)
    || !bindings.some(b=>b.runtimeSessionKey==="agent:"+workspaceId+":*")) return false;
  try { probe(); return false; }
  catch (e) {
    if (e instanceof Error && e.message==="missing exact-session collection") return true;
    throw e;
  }
}

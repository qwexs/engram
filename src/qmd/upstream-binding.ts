import { isAbsolute } from "node:path";
import { upstreamExecutor } from "./upstream-executor.ts";
import type { SdkReader } from "./read.ts";
import type { QmdMaintenanceExecutor } from "./maintenance.ts";
import type { QmdContext } from "./types.ts";

// The host owns the store lifetime. Neither CLI input nor workspace config
// can select a store, change the index, or grant access to a collection.
export function bindUpstream(
  index: QmdContext["physicalIndex"],
  store: SdkReader["store"] & Parameters<typeof upstreamExecutor>[1],
  jinaKey: string,
  request?: SdkReader["request"],
): { sdk: SdkReader; execute: QmdMaintenanceExecutor } {
  const { key, path } = index;
  if (!key || !isAbsolute(path) || store.dbPath !== path) throw Error("SDK index mismatch");
  const maintain = upstreamExecutor(path, store);
  return {
    sdk: { store, indexKey: key, jinaKey, request },
    execute: async (context, invocation, auth) => {
      if (context.physicalIndex.key !== key || store.dbPath !== path) throw Error("SDK index mismatch");
      return maintain(context, invocation, auth);
    },
  };
}

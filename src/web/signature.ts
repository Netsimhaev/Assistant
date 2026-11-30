/**
 * Is the isolated browser signed and live for this business?
 *
 * Two halves, like every other connection: the owner's signature (the active
 * charter names a connection `web` on the `browser` channel) and the
 * operational state (`connection_bindings` has a `live` row for system
 * `web`). A charter that cannot be read is "not signed" — this check must
 * never throw, it only refuses (`probeActiveCharter` returns the failure).
 */
import type { BusinessDb } from '../db/pool.js';
import { probeActiveCharter } from '../charter/store.js';
import { loadBindings } from '../orchestrator/bindings.js';

/** The one system name the browser connection is signed and bound under. */
export const WEB_SYSTEM = 'web';

export async function webSigned(db: BusinessDb): Promise<boolean> {
  const probe = await probeActiveCharter(db);
  if (!probe.ok || probe.active === null) return false;
  const signed = probe.active.charter.connections.some(
    (connection) => connection.system === WEB_SYSTEM && connection.channel === 'browser',
  );
  if (!signed) return false;
  return (await loadBindings(db)).some((binding) => binding.system === WEB_SYSTEM && binding.status === 'live');
}

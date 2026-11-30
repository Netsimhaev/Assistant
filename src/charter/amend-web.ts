/**
 * The charter amendment that signs the isolated browser ("web") for the business.
 *
 * Same shape as `amend-whatsapp-contacts.ts`: one fixed change —
 *   1. a `web` connection on the `browser` channel is added, serving the three
 *      browser tools the research run uses (`web.search` and `browser.nav_click`
 *      are read-only and need no channel);
 *   2. the search provider (`brave-search`) is added to
 *      `data.subprocessorsAllowed` if absent — the queries go through it;
 *   3. a new `charterVersion`, `effectiveFrom` now, `supersedes` the active one.
 * Every other field is copied verbatim.
 *
 * `webSigned` (src/web/signature.ts) reads exactly this connection: system
 * `web`, channel `browser`.
 *
 * The revert removes the connection and leaves `subprocessorsAllowed` as it is:
 * an allowance left in place never widens anything.
 */
import { ulid } from 'ulid';
import type { BusinessCharter, UnsignedCharter } from '../domain/charter.js';
import type { CharterConnection } from '../domain/connection.js';

export const WEB_SYSTEM = 'web';
export const WEB_SUBPROCESSOR = 'brave-search';
export const WEB_LABEL = 'גלישה באינטרנט';
const WEB_SERVES = ['browser.navigate', 'browser.snapshot', 'browser.screenshot'];

export class WebAlreadyDeclaredError extends Error {
  constructor(charterVersion: string) {
    super(`charter ${charterVersion} already declares a "${WEB_SYSTEM}" connection; refusing to add a second`);
    this.name = 'WebAlreadyDeclaredError';
  }
}

export class NoWebToRevertError extends Error {
  constructor(charterVersion: string) {
    super(`charter ${charterVersion} declares no "${WEB_SYSTEM}" connection; nothing to revert`);
    this.name = 'NoWebToRevertError';
  }
}

export function webConnection(): CharterConnection {
  return {
    system: WEB_SYSTEM,
    label: WEB_LABEL,
    channel: 'browser',
    serves: [...WEB_SERVES],
    target: WEB_SYSTEM,
    subprocessor: WEB_SUBPROCESSOR,
  };
}

/** A positive match: a connection named `web` on the browser channel. */
export function declaresWeb(charter: BusinessCharter): boolean {
  return charter.connections.some((c) => c.system === WEB_SYSTEM);
}

/** Whether signing would add the subprocessor to the allowed list — for the sign page. */
export function webSubprocessorAdded(active: BusinessCharter): boolean {
  return !active.data.subprocessorsAllowed.includes(WEB_SUBPROCESSOR);
}

export function buildWebAmendment(active: BusinessCharter, now: Date): UnsignedCharter {
  if (declaresWeb(active)) throw new WebAlreadyDeclaredError(active.charterVersion);
  const { signature: _signature, ...rest } = structuredClone(active);
  return {
    ...rest,
    charterVersion: `${active.charterVersion}.web-${ulid()}`,
    effectiveFrom: now.toISOString(),
    supersedes: active.charterVersion,
    connections: [...rest.connections, webConnection()],
    data: {
      ...rest.data,
      subprocessorsAllowed: rest.data.subprocessorsAllowed.includes(WEB_SUBPROCESSOR)
        ? rest.data.subprocessorsAllowed
        : [...rest.data.subprocessorsAllowed, WEB_SUBPROCESSOR],
    },
  };
}

export function buildWebRevert(active: BusinessCharter, now: Date): UnsignedCharter {
  if (!declaresWeb(active)) throw new NoWebToRevertError(active.charterVersion);
  const { signature: _signature, ...rest } = structuredClone(active);
  return {
    ...rest,
    charterVersion: `${active.charterVersion}.web-revert-${ulid()}`,
    effectiveFrom: now.toISOString(),
    supersedes: active.charterVersion,
    connections: rest.connections.filter((c) => c.system !== WEB_SYSTEM),
  };
}

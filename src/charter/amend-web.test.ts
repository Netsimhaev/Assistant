import { describe, expect, it } from 'vitest';
import { BusinessCharter } from '../domain/charter.js';
import { canonicalHash } from '../util/canonical.js';
import { buildCharter } from '../test/fixtures.js';
import {
  NoWebToRevertError,
  WEB_SUBPROCESSOR,
  WEB_SYSTEM,
  WebAlreadyDeclaredError,
  buildWebAmendment,
  buildWebRevert,
  declaresWeb,
} from './amend-web.js';
import { signCharter } from './sign.js';

const NOW = new Date('2026-11-29T08:00:00.000Z');

function sign(u: ReturnType<typeof buildWebAmendment>): BusinessCharter {
  return BusinessCharter.parse(signCharter(u, { signedByPersonId: 'owner', method: 'dashboard_click', signedAt: NOW }));
}

function rest(c: object): object {
  const { charterVersion: _v, effectiveFrom: _e, supersedes: _s, connections: _c, data, signature: _g, ...others } = c as Record<string, unknown>;
  const { subprocessorsAllowed: _p, ...dataRest } = data as Record<string, unknown>;
  return { ...others, data: dataRest };
}

describe('buildWebAmendment', () => {
  it('amendment adds web and brave-search and copies the rest', () => {
    const active = buildCharter();
    const next = buildWebAmendment(active, NOW);
    expect(next.connections.find((c) => c.system === WEB_SYSTEM)).toEqual({
      system: 'web',
      label: expect.any(String),
      channel: 'browser',
      serves: ['browser.navigate', 'browser.snapshot', 'browser.screenshot'],
      target: 'web',
      subprocessor: 'brave-search',
    });
    expect(WEB_SUBPROCESSOR).toBe('brave-search');
    expect(next.data.subprocessorsAllowed).toContain('brave-search');
    expect(next.supersedes).toBe(active.charterVersion);
    expect(canonicalHash(rest(next))).toBe(canonicalHash(rest(active)));
    expect(next.connections.filter((c) => c.system !== WEB_SYSTEM)).toEqual(active.connections);
  });

  it('the signed charter parses under 1.4', () => {
    const signed = sign(buildWebAmendment(buildCharter(), NOW));
    expect(signed.schemaVersion).toBe('1.4');
    expect(declaresWeb(signed)).toBe(true);
  });

  it('refuses a second declaration', () => {
    const signed = sign(buildWebAmendment(buildCharter(), NOW));
    expect(() => buildWebAmendment(signed, NOW)).toThrow(WebAlreadyDeclaredError);
  });
});

describe('buildWebRevert', () => {
  it('removes the connection and leaves the subprocessor', () => {
    const base = buildCharter();
    const signed = sign(buildWebAmendment(base, NOW));
    const back = buildWebRevert(signed, NOW);
    expect(back.connections).toEqual(base.connections);
    expect(back.data.subprocessorsAllowed).toContain('brave-search');
    expect(back.supersedes).toBe(signed.charterVersion);
  });
  it('throws when nothing to revert', () => {
    expect(() => buildWebRevert(buildCharter(), NOW)).toThrow(NoWebToRevertError);
  });
});

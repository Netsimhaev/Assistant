import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, withBusiness } from '../db/pool.js';
import { resetDatabase, testDb, TEST_BUSINESS } from '../test/db.js';
import { buildCharter } from '../test/fixtures.js';
import { installCharter } from '../charter/store.js';
import { upsertBinding } from '../orchestrator/bindings.js';
import type { CharterConnection } from '../domain/connection.js';
import { webSigned } from './signature.js';

const WEB: CharterConnection = {
  system: 'web',
  label: 'דפדפן מבודד',
  channel: 'browser',
  serves: ['web.research'],
  target: null,
  subprocessor: null,
};

async function bind(status: 'live' | 'disconnected'): Promise<void> {
  await withBusiness(TEST_BUSINESS, (db) =>
    upsertBinding(
      db,
      { system: 'web', status, endpoint: null, credentialRef: null, provider: null, lastOkAt: null, lastError: null },
      { by: 'test' },
    ),
  );
}

describe('webSigned', () => {
  beforeEach(async () => {
    await resetDatabase();
  });
  afterAll(async () => {
    await closePool();
  });

  it('is false with no charter at all', async () => {
    expect(await withBusiness(TEST_BUSINESS, (db) => webSigned(db))).toBe(false);
  });

  it('is false when the charter does not name the connection, even with a live binding', async () => {
    await withBusiness(TEST_BUSINESS, (db) => installCharter(db, buildCharter({ connections: [] })));
    await bind('live');
    expect(await withBusiness(TEST_BUSINESS, (db) => webSigned(db))).toBe(false);
  });

  it('is false when signed but the binding is not live', async () => {
    await withBusiness(TEST_BUSINESS, (db) => installCharter(db, buildCharter({ connections: [WEB] })));
    await bind('disconnected');
    expect(await withBusiness(TEST_BUSINESS, (db) => webSigned(db))).toBe(false);
  });

  it('is false when signed with no binding row', async () => {
    await withBusiness(TEST_BUSINESS, (db) => installCharter(db, buildCharter({ connections: [WEB] })));
    expect(await withBusiness(TEST_BUSINESS, (db) => webSigned(db))).toBe(false);
  });

  it('is true when signed on the browser channel and the binding is live', async () => {
    await withBusiness(TEST_BUSINESS, (db) => installCharter(db, buildCharter({ connections: [WEB] })));
    await bind('live');
    expect(await withBusiness(TEST_BUSINESS, (db) => webSigned(db))).toBe(true);
  });

  it('is false when the charter cannot be read (stale schema) instead of throwing', async () => {
    await withBusiness(TEST_BUSINESS, (db) => installCharter(db, buildCharter({ connections: [WEB] })));
    await bind('live');
    await testDb().query(`UPDATE charter_versions SET charter = jsonb_set(charter, '{schemaVersion}', '"0.1"')`);
    expect(await withBusiness(TEST_BUSINESS, (db) => webSigned(db))).toBe(false);
  });
});

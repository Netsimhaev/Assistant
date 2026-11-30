import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ulid } from 'ulid';
import { closePool, transaction, withBusiness } from '../db/pool.js';
import { resetDatabase, testDb } from '../test/db.js';
import { buildCharter } from '../test/fixtures.js';
import { installCharter } from '../charter/store.js';
import { createJob, transition } from '../orchestrator/jobs.js';
import { writeMemory } from '../memory/store.js';
import { recordSignature } from './signatures.js';
import type { ErasurePlan } from './erasure-plan.js';
import { buildErasurePlan } from './erasure-plan.js';
import { ErasureAuditUnrecordedError, ErasureRefusedError, executeErasure } from './erasure.js';

const BUSINESS = 'test-business';
const RONIT = 'ronit@beta-log.example';

/** Content that must not survive a scrub, distinctive enough to assert on. */
const SIGNED_SECRET = 'zz-signed-approval-content';

async function seed(): Promise<{ jobId: string }> {
  const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter({ version: 'erase-exec' })));
  const job = await withBusiness(BUSINESS, (db) => createJob(db, {
    charterVersion: bundle.charterVersion,
    provenance: 'boss',
    title: `מייל אל ${RONIT}`,
  }));
  await testDb().query(
    `INSERT INTO job_authorizations (business_id, job_id, action_class, recipients)
     VALUES ($1, $2, 'email.reply', ARRAY[$3])`,
    [BUSINESS, job.jobId, RONIT],
  );
  await withBusiness(BUSINESS, (db) => writeMemory(
    db,
    { jobId: job.jobId, kind: 'entity', subjectKey: RONIT, body: { name: 'רונית' } },
  ));
  return { jobId: job.jobId };
}

/** A bare job, a fresh charter, nothing else attached. */
async function bareJob(title: string): Promise<string> {
  const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter({ version: `er-x-${ulid()}` })));
  const job = await withBusiness(BUSINESS, (db) => createJob(db, {
    charterVersion: bundle.charterVersion,
    provenance: 'boss',
    title,
  }));
  return job.jobId;
}

async function insertDocument(
  documentId: string,
  storedPath: string,
  sha: string = 'a'.repeat(64),
): Promise<void> {
  await testDb().query(
    `INSERT INTO documents (document_id, business_id, source, original_name, media_type, sha256, byte_size, stored_path, status)
     VALUES ($1, $2, 'manual', 'doc.txt', 'text/plain', $4, 12, $3, 'extracted')`,
    [documentId, BUSINESS, storedPath, sha],
  );
}

async function insertReading(readingId: string, documentId: string, briefHash: string): Promise<void> {
  await testDb().query(
    `INSERT INTO document_readings
       (reading_id, business_id, document_id, status, content, provenance, model, prompt_version, brief_hash)
     VALUES ($1, $2, $3, 'read', '{}', 'boss', 'test-model', 'v1', $4)`,
    [readingId, BUSINESS, documentId, briefHash],
  );
}

async function insertProposal(proposalId: string, readingId: string, jobId: string | null): Promise<void> {
  await testDb().query(
    `INSERT INTO proposals (proposal_id, business_id, reading_id, status, content, model, prompt_version, raw, job_id)
     VALUES ($1, $2, $3, 'proposed', '{}', 'test-model', 'v1', '', $4)`,
    [proposalId, BUSINESS, readingId, jobId],
  );
}

/**
 * A sentinel that forces the audit insert to fail, without stubbing
 * `appendAudit`. Same harness as `src/governance/killswitch.test.ts`
 * (`test_force_audit_failure` / `force_audit_failure`), keyed on
 * `NEW.kind = 'erasure'` instead of a reason substring — an erasure's reason
 * never carries the identity being erased, so there is nothing safe to grep
 * for in it, but `kind` is exactly this row's discriminator.
 */
async function installAuditFailureTrigger(): Promise<void> {
  await testDb().query(`
    CREATE OR REPLACE FUNCTION test_force_erasure_audit_failure() RETURNS trigger AS $$
    BEGIN
      IF NEW.kind = 'erasure' THEN
        RAISE EXCEPTION 'forced erasure audit failure for test';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS force_erasure_audit_failure ON audit_log;
    CREATE TRIGGER force_erasure_audit_failure
      BEFORE INSERT ON audit_log
      FOR EACH ROW EXECUTE FUNCTION test_force_erasure_audit_failure();
  `);
}

async function removeAuditFailureTrigger(): Promise<void> {
  await testDb().query(`
    DROP TRIGGER IF EXISTS force_erasure_audit_failure ON audit_log;
    DROP FUNCTION IF EXISTS test_force_erasure_audit_failure();
  `);
}

describe('executeErasure', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await closePool();
  });

  /**
   * The erasure's transaction must commit before the disk and the audit row.
   * Joined to a caller's open transaction it could still roll back after the
   * files were unlinked, so a db already inside one is refused — and nothing
   * is deleted.
   */
  it('refuses a db that is already inside a transaction, deleting nothing', async () => {
    await seed();
    const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'contact', identifier: RONIT }));

    await expect(
      withBusiness(BUSINESS, (bdb) => transaction(bdb, (tx) => executeErasure(tx, plan))),
    ).rejects.toThrow(/outside a transaction/);

    const memories = await testDb().query('SELECT 1 FROM memories WHERE business_id=$1', [BUSINESS]);
    expect(memories.rows).toHaveLength(1);
  });

  it('deletes what the plan lists and scrubs what it says to scrub', async () => {
    const { jobId } = await seed();
    const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'contact', identifier: RONIT }));

    await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));

    const memories = await testDb().query('SELECT 1 FROM memories WHERE business_id=$1', [BUSINESS]);
    expect(memories.rows).toHaveLength(0);

    const auth = await testDb().query('SELECT 1 FROM job_authorizations WHERE job_id=$1', [jobId]);
    expect(auth.rows).toHaveLength(0);

    // The job survives, emptied — audit rows point at it.
    const job = await testDb().query<{ title: string | null }>(
      'SELECT title FROM jobs WHERE job_id=$1',
      [jobId],
    );
    expect(job.rows).toHaveLength(1);
    expect(job.rows[0]?.title).toBeNull();
  });

  /**
   * The path is relative in the column, as `ingest.ts` writes it, and the
   * plan is what turns it into something `unlink` can act on. Written against
   * a temp root injected into the plan builder, exactly as `verify.ts`'s tests
   * inject theirs.
   *
   * **`filesRemoved === 1` is the load-bearing half.** An already-absent file
   * is tolerated, so a run that resolved the path wrongly and deleted nothing
   * still leaves `access()` rejecting and `filesFailed` empty. Only the count
   * separates "we deleted it" from "we never found it" — which is precisely
   * how the relative-path defect stayed invisible.
   */
  it('deletes the file a relative stored_path points at, under the document root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'erase-root-'));
    const relative = `${BUSINESS}/DOC-REL/original.txt`;
    await mkdir(join(root, BUSINESS, 'DOC-REL'), { recursive: true });
    await writeFile(join(root, relative), 'תוכן', 'utf8');
    await insertDocument('DOC-REL', relative);

    const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'document', documentId: 'DOC-REL' }, { documentRoot: root }));
    const outcome = await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));

    expect(outcome.filesRemoved).toBe(1);
    expect(outcome.filesAlreadyGone).toEqual([]);
    expect(outcome.filesFailed).toEqual([]);
    await expect(access(join(root, relative))).rejects.toThrow();
  });

  /**
   * Tolerating an already-absent file is right — the goal was that it not be
   * there, and it is not. Being indistinguishable from a deletion we performed
   * is what let a total failure to delete anything read as a clean run.
   */
  it('counts an already-absent file apart from one it actually deleted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'erase-gone-'));
    const relative = `${BUSINESS}/DOC-GONE/original.txt`;
    await insertDocument('DOC-GONE', relative);

    const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'document', documentId: 'DOC-GONE' }, { documentRoot: root }));
    const outcome = await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));

    expect(outcome.filesRemoved).toBe(0);
    expect(outcome.filesAlreadyGone).toEqual([join(root, relative)]);
    expect(outcome.filesFailed).toEqual([]);
  });

  it('refuses to run a plan that carries a refusal', async () => {
    const { jobId } = await seed();
    for (const to of ['understand', 'plan', 'execute'] as const) {
      await withBusiness(BUSINESS, (db) => transition(db, jobId, { to, actor: 'orchestrator', reason: 'setup' }));
    }
    const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'contact', identifier: RONIT }));
    expect(plan.refusals.length).toBeGreaterThan(0);

    await expect(withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan))).rejects.toBeInstanceOf(
      ErasureRefusedError,
    );

    // And nothing was touched on the way to refusing.
    const memories = await testDb().query('SELECT 1 FROM memories WHERE business_id=$1', [BUSINESS]);
    expect(memories.rows).toHaveLength(1);
  });

  /**
   * The audit row is the one record that survives an erasure, so what it does
   * NOT say is the point: a row naming the contact would make the append-only
   * log the single place that name lives forever.
   */
  it('records that an erasure happened, with counts and without the identity', async () => {
    await seed();
    const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'contact', identifier: RONIT }));

    const outcome = await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));
    // The real total, from the statements' own row counts — not a loose
    // "contains a digit" check, which almost any reason string would satisfy.
    const total = outcome.deleted.reduce((sum, item) => sum + item.count, 0);
    expect(total).toBeGreaterThan(0);

    const { rows } = await testDb().query<{ kind: string; reason: string }>(
      `SELECT kind, reason FROM audit_log WHERE business_id=$1 AND kind='erasure'`,
      [BUSINESS],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.reason).not.toContain(RONIT);
    expect(rows[0]?.reason).not.toContain('רונית');
    expect(rows[0]?.reason).toContain(`${total} פריטים`);
  });

  /**
   * C1: `documents` cascades onto `document_readings`, which cascades onto
   * `proposals`. A `document` anchor's `jobIds` starts empty (it names no
   * contact and no window), so before the resolver closed over readings and
   * proposals, `countItems` reported zero proposals while the cascade was
   * about to destroy every proposal on the document's readings — the preview
   * silently undercounted exactly what its own cascade does.
   *
   * This test fails against the pre-fix resolver: `plan.items` reports 0 for
   * `proposals` even though the row above is about to be (and, via cascade,
   * still would be) destroyed. Confirmed by hand before this fix landed.
   */
  it('a document anchor counts the proposal its own cascade is about to destroy', async () => {
    const jobId = await bareJob('document-anchor-cascade');
    const documentId = `DOC-${ulid()}`;
    await insertDocument(documentId, `nowhere/${documentId}.txt`);

    const readingId = `READ-${ulid()}`;
    await testDb().query(
      `INSERT INTO document_readings
         (reading_id, business_id, document_id, status, content, provenance, model, prompt_version, brief_hash)
       VALUES ($1, $2, $3, 'read', '{}', 'boss', 'test-model', 'v1', 'hash-c1')`,
      [readingId, BUSINESS, documentId],
    );
    const proposalId = `PROP-${ulid()}`;
    await testDb().query(
      `INSERT INTO proposals (proposal_id, business_id, reading_id, status, content, model, prompt_version, raw, job_id)
       VALUES ($1, $2, $3, 'proposed', '{}', 'test-model', 'v1', '', $4)`,
      [proposalId, BUSINESS, readingId, jobId],
    );

    const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'document', documentId }));
    const proposalsItem = plan.items.find((item) => item.table === 'proposals');
    expect(proposalsItem?.count).toBe(1);
    expect(plan.jobIds).toContain(jobId);

    const outcome = await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));
    const deletedProposals = outcome.deleted.find((item) => item.table === 'proposals');
    expect(deletedProposals?.count).toBe(1);

    const remaining = await testDb().query('SELECT 1 FROM proposals WHERE proposal_id=$1', [proposalId]);
    expect(remaining.rows).toHaveLength(0);
  });

  /**
   * I1: atomicity is the single most important property of this file, and it
   * is otherwise untested — replacing the transaction with plain
   * `testDb().query` calls would leave every other test in this file green.
   * Built by hand with a deliberately empty `refusals`: `buildErasurePlan`
   * would itself refuse a signed document, so the only way to exercise the
   * executor's OWN atomicity guarantee, independent of the planner's, is to
   * hand it a plan that reaches the transaction. What actually trips here is
   * the DB constraint (`signatures.document_id … ON DELETE RESTRICT`,
   * migration 020), not the planner.
   *
   * Confirmed by hand against an autocommit version of `executeErasure`
   * (`client.query` replaced by `testDb().query`, `BEGIN`/`COMMIT`/
   * `ROLLBACK` removed): the memory delete commits on its own before the
   * `documents` delete fails, and this test fails because the memory row is
   * gone.
   */
  it('rolls back the whole transaction when one statement fails partway through', async () => {
    const jobId = await bareJob('rollback-target');
    const memory = await withBusiness(BUSINESS, (db) => writeMemory(
      db,
      { jobId, kind: 'entity', subjectKey: 'rollback-subject', body: {} },
    ));

    const documentId = `DOC-${ulid()}`;
    await insertDocument(documentId, `nowhere/${documentId}.txt`);
    await withBusiness(BUSINESS, (bdb) => recordSignature(
      bdb,
      {
        signatureId: `SIG-${ulid()}`,
        documentId,
        signedSha256: 'c'.repeat(64),
        approvalId: `AP-${ulid()}`,
        signedBy: 'owner',
      }
    ));

    const plan: ErasurePlan = {
      anchor: { kind: 'document', documentId },
      jobIds: [jobId],
      documentIds: [documentId],
      memoryIds: [memory.memoryId],
      digestIds: [],
      draftIds: [],
      mailIds: [],
      ledgerItemIds: [],
      ledgerRuleIds: [],
      colleagueIds: [],
      setupPackageMatched: false,
      productionIds: [],
      savedCopies: [],
      calendarEventsKept: [],
      externalEventIds: [],
      contactSuggestionIds: [],
      webRunIds: [],
      externalSystemsKept: [],
        descriptionMentionsContact: false,
        topicMentionsContact: false,
      filesNotDeleted: [],
      filePaths: [],
      items: [],
      excluded: [],
      refusals: [],
    };

    await expect(withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan))).rejects.toThrow();

    const memories = await testDb().query('SELECT 1 FROM memories WHERE memory_id=$1', [memory.memoryId]);
    expect(memories.rows).toHaveLength(1);

    const doc = await testDb().query('SELECT 1 FROM documents WHERE document_id=$1', [documentId]);
    expect(doc.rows).toHaveLength(1);
  });

  /**
   * I2: only three of the statements had any coverage before this test —
   * deleting any of the other lines left the whole suite green. One row
   * seeded for every statement; removing any single line from
   * `executeErasure` must make this fail. Thirteen since the signed-approval
   * scrub of spec §5.1.1 was implemented (final review, N3); fifteen since
   * migration 028's `agent_envelopes`/`verification_verdicts` were wired in
   * (Task 8, fix round 1, item 3) — the invariant scan proves the *rows*
   * disappear, but nothing before this asserted `plan.items`/`outcome.deleted`
   * for either table, so deleting either `await one(...)` block in
   * `countItems` or either `del(...)` call here left the whole suite green.
   * The `jobs` row here also carries `awaiting_envelope_id`, so this is the
   * same seed that proves fix round 1's item 2: the envelope is destroyed and
   * the dangling pointer on the job it named is cleared alongside `title`,
   * not left pointing at a row that no longer exists.
   */
  /**
   * `digests` (migration 040) is included here deliberately, by a
   * `digestIds` array set BY HAND rather than produced by
   * `buildErasurePlan`'s own discovery query — the whole point of this test
   * is to exercise `executeErasure`/`DIGESTS_ERASED_PREDICATE` on their own,
   * independent of discovery, so a mutation that removes the discovery
   * query in `erasure-plan.ts` leaves this test (and the deletion it proves)
   * untouched. See `erasure-plan.test.ts`'s own digest tests for the
   * discovery half.
   */
  it('touches every one of the sixteen statements — deletes vanish, scrubs stay and empty', async () => {
    const jobId = await bareJob('twelve-statements');

    const documentId = `DOC-${ulid()}`;
    await insertDocument(documentId, `nowhere/${documentId}.txt`);
    await testDb().query(
      `INSERT INTO document_artifacts (business_id, document_id, ordinal, kind, content)
       VALUES ($1, $2, 0, 'text', '{}')`,
      [BUSINESS, documentId],
    );
    const readingId = `READ-${ulid()}`;
    await testDb().query(
      `INSERT INTO document_readings
         (reading_id, business_id, document_id, status, content, provenance, model, prompt_version, brief_hash)
       VALUES ($1, $2, $3, 'read', '{}', 'boss', 'test-model', 'v1', 'hash-i2')`,
      [readingId, BUSINESS, documentId],
    );
    const proposalId = `PROP-${ulid()}`;
    await testDb().query(
      `INSERT INTO proposals (proposal_id, business_id, reading_id, status, content, model, prompt_version, raw, job_id)
       VALUES ($1, $2, $3, 'proposed', '{}', 'test-model', 'v1', '', $4)`,
      [proposalId, BUSINESS, readingId, jobId],
    );
    const unsignedApproval = `AP-${ulid()}`;
    await testDb().query(
      `INSERT INTO approval_requests
         (approval_id, business_id, job_id, action_class, summary, detail, risk,
          proposed_tool, proposed_input, input_hash, expires_at)
       VALUES ($1, $2, $3, 'email.reply', 'x', 'x', '{}', 'mail.send', '{}', 'h', $4)`,
      [unsignedApproval, BUSINESS, jobId, new Date(Date.now() + 3600_000).toISOString()],
    );
    // The thirteenth statement: an approval a signature points at is emptied
    // and kept, not deleted (spec §5.1.1). The signature hangs off a SECOND
    // document, one this plan does not name, so the signed-document refusal
    // is not what is being exercised here.
    const signedApproval = `AP-${ulid()}`;
    await testDb().query(
      `INSERT INTO approval_requests
         (approval_id, business_id, job_id, action_class, summary, detail, risk,
          proposed_tool, proposed_input, input_hash, expires_at)
       VALUES ($1, $2, $3, 'email.reply', $5, $5, '{}', 'mail.send', '{}', 'h2', $4)`,
      [
        signedApproval,
        BUSINESS,
        jobId,
        new Date(Date.now() + 3600_000).toISOString(),
        SIGNED_SECRET,
      ],
    );
    const otherDocument = `DOC-${ulid()}`;
    await insertDocument(otherDocument, `nowhere/${otherDocument}.txt`, 'b'.repeat(64));
    await withBusiness(BUSINESS, (bdb) => recordSignature(
      bdb,
      {
        signatureId: `SIG-${ulid()}`,
        documentId: otherDocument,
        signedSha256: 'e'.repeat(64),
        approvalId: signedApproval,
        signedBy: 'owner',
      }
    ));
    await testDb().query(
      `INSERT INTO boss_instructions (instruction_id, business_id, job_id, text, text_origin)
       VALUES ($1, $2, $3, 'x', 'typed')`,
      [`INS-${ulid()}`, BUSINESS, jobId],
    );
    await testDb().query(
      `INSERT INTO job_plans (business_id, job_id, plan_hash, plan)
       VALUES ($1, $2, 'h1', '{}'::jsonb)`,
      [BUSINESS, jobId],
    );
    await testDb().query(
      `INSERT INTO job_authorizations (business_id, job_id, action_class, recipients)
       VALUES ($1, $2, 'email.reply', ARRAY['x@example.com'])`,
      [BUSINESS, jobId],
    );
    const envelopeId = `ENV-${ulid()}`;
    await testDb().query(
      `INSERT INTO agent_envelopes
         (business_id, envelope_id, correlation_id, causal_chain, from_agent, to_agent,
          kind, intent, payload, context_refs, context_refs_hash, constraints, hops,
          idempotency_key, parent_job_id)
       VALUES ($1, $2, $2, ARRAY['office.manager'], 'office.manager', 'ops.web',
               'help_request', 'lookup_contact', '{}'::jsonb, '[]'::jsonb, 'hash-i2env',
               '{}'::jsonb, 1, $3, $4)`,
      [BUSINESS, envelopeId, `idem-${ulid()}`, jobId],
    );
    // Standing in for what a parked delegation looks like: a job with a live
    // pointer to the very envelope row this erasure is about to delete. See
    // `JOBS_SCRUBBED_PREDICATE`'s docblock for why leaving this uncleared
    // kills a parked parent on the next scheduler pass.
    await testDb().query('UPDATE jobs SET awaiting_envelope_id = $2 WHERE job_id = $1', [
      jobId,
      envelopeId,
    ]);
    await testDb().query(
      `INSERT INTO verification_verdicts (business_id, job_id, verdict)
       VALUES ($1, $2, '{}'::jsonb)`,
      [BUSINESS, jobId],
    );
    await withBusiness(BUSINESS, (db) => transition(db, jobId, { to: 'understand', actor: 'orchestrator', reason: 'seed reason' }));
    await testDb().query(
      `INSERT INTO job_step_results (business_id, job_id, plan_hash, step_id, external_id)
       VALUES ($1, $2, 'h1', 's1', 'ext-123')`,
      [BUSINESS, jobId],
    );
    const memory = await withBusiness(BUSINESS, (db) => writeMemory(
      db,
      { jobId, kind: 'entity', subjectKey: 'i2-subject', body: {} },
    ));
    const digestId = `DG-${ulid()}`;
    await testDb().query(
      `INSERT INTO digests (digest_id, business_id, kind, window_start, window_end, body, had_content)
       VALUES ($1, $2, 'daily', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', 'x', true)`,
      [digestId, BUSINESS],
    );
    const draftId = `DR-${ulid()}`;
    await testDb().query(
      `INSERT INTO charter_interview_drafts (draft_id, business_id, answers) VALUES ($1, $2, '{}')`,
      [draftId, BUSINESS],
    );

    const plan: ErasurePlan = {
      anchor: { kind: 'document', documentId },
      jobIds: [jobId],
      documentIds: [documentId],
      memoryIds: [memory.memoryId],
      digestIds: [digestId],
      draftIds: [draftId],
      mailIds: [],
      ledgerItemIds: [],
      ledgerRuleIds: [],
      colleagueIds: [],
      setupPackageMatched: false,
      productionIds: [],
      savedCopies: [],
      calendarEventsKept: [],
      externalEventIds: [],
      contactSuggestionIds: [],
      webRunIds: [],
      externalSystemsKept: [],
        descriptionMentionsContact: false,
        topicMentionsContact: false,
      filesNotDeleted: [],
      filePaths: [],
      items: [],
      excluded: [],
      refusals: [],
    };

    const outcome = await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));
    // Keyed by table AND action: `approval_requests` now reports both a
    // delete and a scrub, and a map keyed by table alone would silently let
    // one stand in for the other.
    const byStatement = new Map(
      outcome.deleted.map((item) => [`${item.table}:${item.action}`, item]),
    );

    expect(byStatement.get('memories:delete')).toEqual({ table: 'memories', action: 'delete', count: 1 });
    expect(byStatement.get('document_artifacts:delete')).toEqual({ table: 'document_artifacts', action: 'delete', count: 1 });
    expect(byStatement.get('document_readings:delete')).toEqual({ table: 'document_readings', action: 'delete', count: 1 });
    expect(byStatement.get('proposals:delete')).toEqual({ table: 'proposals', action: 'delete', count: 1 });
    expect(byStatement.get('approval_requests:delete')).toEqual({ table: 'approval_requests', action: 'delete', count: 1 });
    expect(byStatement.get('approval_requests:scrub')).toEqual({ table: 'approval_requests', action: 'scrub', count: 1 });
    expect(byStatement.get('boss_instructions:delete')).toEqual({ table: 'boss_instructions', action: 'delete', count: 1 });
    expect(byStatement.get('job_plans:delete')).toEqual({ table: 'job_plans', action: 'delete', count: 1 });
    expect(byStatement.get('job_authorizations:delete')).toEqual({ table: 'job_authorizations', action: 'delete', count: 1 });
    expect(byStatement.get('agent_envelopes:delete')).toEqual({ table: 'agent_envelopes', action: 'delete', count: 1 });
    expect(byStatement.get('verification_verdicts:delete')).toEqual({ table: 'verification_verdicts', action: 'delete', count: 1 });
    expect(byStatement.get('documents:delete')).toEqual({ table: 'documents', action: 'delete', count: 1 });
    expect(byStatement.get('digests:delete')).toEqual({ table: 'digests', action: 'delete', count: 1 });
    expect(byStatement.get('charter_interview_drafts:delete')).toEqual({ table: 'charter_interview_drafts', action: 'delete', count: 1 });
    expect(byStatement.get('jobs:scrub')).toEqual({ table: 'jobs', action: 'scrub', count: 1 });
    expect(byStatement.get('job_steps:scrub')?.action).toBe('scrub');
    expect(byStatement.get('job_steps:scrub')?.count ?? 0).toBeGreaterThan(0);
    expect(byStatement.get('job_step_results:scrub')).toEqual({ table: 'job_step_results', action: 'scrub', count: 1 });

    // Deleted rows are gone.
    const deletedChecks: Array<[table: string, column: string, value: string]> = [
      ['memories', 'memory_id', memory.memoryId],
      ['document_artifacts', 'document_id', documentId],
      ['document_readings', 'reading_id', readingId],
      ['proposals', 'proposal_id', proposalId],
      ['job_plans', 'job_id', jobId],
      ['job_authorizations', 'job_id', jobId],
      ['agent_envelopes', 'envelope_id', envelopeId],
      ['verification_verdicts', 'job_id', jobId],
      ['documents', 'document_id', documentId],
      ['digests', 'digest_id', digestId],
      ['charter_interview_drafts', 'draft_id', draftId],
    ];
    for (const [table, column, value] of deletedChecks) {
      const { rows } = await testDb().query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [value]);
      expect(rows, table).toHaveLength(0);
    }
    const approvals = await testDb().query<{ approval_id: string; summary: string }>(
      'SELECT approval_id, summary FROM approval_requests WHERE job_id=$1',
      [jobId],
    );
    // The unsigned card is gone; the signed one is still there and emptied.
    expect(approvals.rows.map((r) => r.approval_id)).toEqual([signedApproval]);
    expect(approvals.rows.map((r) => r.approval_id)).not.toContain(unsignedApproval);
    expect(approvals.rows[0]?.summary).not.toContain(SIGNED_SECRET);
    const instructions = await testDb().query('SELECT 1 FROM boss_instructions WHERE job_id=$1', [jobId]);
    expect(instructions.rows).toHaveLength(0);

    // Scrubbed rows survive, emptied.
    const jobRow = await testDb().query<{ title: string | null; awaiting_envelope_id: string | null }>(
      'SELECT title, awaiting_envelope_id FROM jobs WHERE job_id=$1',
      [jobId],
    );
    expect(jobRow.rows).toHaveLength(1);
    expect(jobRow.rows[0]?.title).toBeNull();
    // The dangling pointer to the now-deleted envelope must not survive —
    // see JOBS_SCRUBBED_PREDICATE's docblock (fix round 1, item 2).
    expect(jobRow.rows[0]?.awaiting_envelope_id).toBeNull();

    const stepRows = await testDb().query<{ reason: string }>('SELECT reason FROM job_steps WHERE job_id=$1', [jobId]);
    expect(stepRows.rows.length).toBeGreaterThan(0);
    for (const row of stepRows.rows) expect(row.reason).toBe('נמחק בהוראת הבעלים');

    const resultRow = await testDb().query<{ external_id: string | null }>(
      'SELECT external_id FROM job_step_results WHERE job_id=$1 AND step_id=$2',
      [jobId, 's1'],
    );
    expect(resultRow.rows).toHaveLength(1);
    expect(resultRow.rows[0]?.external_id).toBeNull();
  });

  /**
   * Fix round 2, item 1. The job in the test above sits in `understand` —
   * `LIVE_PHASES` doesn't cover it either way, so nothing there exercised the
   * one phase that actually matters: `followup`, parked on the very
   * `agent_envelopes` row this erasure deletes. Clearing the pointer alone
   * (fix round 1) leaves such a job in a phase `resumeDelegatedJobs` can no
   * longer find it in (it requires `awaiting_envelope_id IS NOT NULL`) and
   * `wakeDueJobs` never picks up (`wake_at` is NULL for a delegation park) —
   * stranded, not resolved. This test drives a job legally into `followup`
   * with `awaitingEnvelopeId` set, the same shape `requestHelp` produces, and
   * checks both sides of the pair: `plan.items` before execution and
   * `outcome.deleted` after it, plus the job's own final row and history.
   */
  it('moves a parked parent to failed when its own delegation envelope is erased', async () => {
    const jobId = await bareJob('parked-parent');
    const identifier = 'parked@nowhere.example';
    await testDb().query(
      `INSERT INTO job_authorizations (business_id, job_id, action_class, recipients)
       VALUES ($1, $2, 'email.reply', ARRAY[$3])`,
      [BUSINESS, jobId, identifier],
    );

    const envelopeId = `ENV-${ulid()}`;
    await testDb().query(
      `INSERT INTO agent_envelopes
         (business_id, envelope_id, correlation_id, causal_chain, from_agent, to_agent,
          kind, intent, payload, context_refs, context_refs_hash, constraints, hops,
          idempotency_key, parent_job_id)
       VALUES ($1, $2, $2, ARRAY['office.manager'], 'office.manager', 'ops.web',
               'help_request', 'lookup_contact', '{}'::jsonb, '[]'::jsonb, 'hash-parked',
               '{}'::jsonb, 1, $3, $4)`,
      [BUSINESS, envelopeId, `idem-${ulid()}`, jobId],
    );

    // Legally into `followup`, parked on the envelope above — the shape
    // `requestHelp` (`orchestrator/delegate.ts`) produces for a real
    // delegation.
    await withBusiness(BUSINESS, (db) => transition(db, jobId, { to: 'understand', actor: 'orchestrator', reason: 'x' }));
    await withBusiness(BUSINESS, (db) => transition(db, jobId, { to: 'plan', actor: 'orchestrator', reason: 'x' }));
    await withBusiness(BUSINESS, (db) => transition(db, jobId, { to: 'execute', actor: 'orchestrator', reason: 'x' }));
    await withBusiness(BUSINESS, (db) => transition(db, jobId, {
      to: 'followup',
      actor: 'orchestrator',
      reason: 'parked on a delegation',
      awaitingEnvelopeId: envelopeId,
    }));

    const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'contact', identifier }));
    expect(plan.jobIds).toContain(jobId);
    expect(plan.refusals).toEqual([]);
    // Side one of the pair: the preview counts it before anything runs.
    expect(plan.items.find((i) => i.table === 'jobs' && i.action === 'fail')).toEqual({
      table: 'jobs',
      action: 'fail',
      count: 1,
    });

    const outcome = await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));
    // Side two of the pair: the executor reports the same disposition.
    expect(outcome.deleted.find((i) => i.table === 'jobs' && i.action === 'fail')).toEqual({
      table: 'jobs',
      action: 'fail',
      count: 1,
    });

    const jobRow = await testDb().query<{
      phase: string;
      closed_at: Date | null;
      awaiting_envelope_id: string | null;
    }>('SELECT phase, closed_at, awaiting_envelope_id FROM jobs WHERE job_id=$1', [jobId]);
    expect(jobRow.rows[0]?.phase).toBe('failed');
    expect(jobRow.rows[0]?.closed_at).not.toBeNull();
    expect(jobRow.rows[0]?.awaiting_envelope_id).toBeNull();

    // A reason exists, names no contact, and it is not the generic scrub
    // text — it is written after the job_steps reason-scrub runs.
    const steps = await testDb().query<{ reason: string }>(
      `SELECT reason FROM job_steps WHERE job_id=$1 AND from_phase='followup' AND to_phase='failed'`,
      [jobId],
    );
    expect(steps.rows).toHaveLength(1);
    expect(steps.rows[0]?.reason).not.toContain(identifier);
    expect(steps.rows[0]?.reason).not.toBe('נמחק בהוראת הבעלים');

    // Fix round 4, item 1: this is the ONE fixture where the fail count is
    // non-zero, which makes it the only place that can tell the fixed total
    // formula apart from the pre-fix one — every other test's fail count is
    // 0, so `outcome.deleted.reduce(...)` over every action and
    // `.filter(i => i.action !== 'fail').reduce(...)` agree by coincidence
    // and neither would catch the exclusion being deleted. This job's own
    // `jobs:scrub` (pointer cleared) AND `jobs:fail` (moved to failed) both
    // count the SAME physical row, so an unfiltered sum here would be
    // provably wrong, not just double-counted by accident.
    const total = outcome.deleted
      .filter((item) => item.action !== 'fail')
      .reduce((sum, item) => sum + item.count, 0);
    const { rows: auditRows } = await testDb().query<{ reason: string }>(
      `SELECT reason FROM audit_log WHERE business_id=$1 AND kind='erasure'`,
      [BUSINESS],
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.reason).toContain(`${total} פריטים`);
  });

  /**
   * I4: the plan-time refusal reads `jobs.phase` with no lock and is never
   * read again. A job that was quiet when the preview was built but that the
   * scheduler wakes into `execute` before the owner confirms would otherwise
   * have `job_plans`/`job_authorizations` deleted mid-run. The executor must
   * re-check liveness itself, under a lock, using the same plan the owner
   * already approved.
   */
  it('refuses at execution time when a job the plan touches went live after the preview was built', async () => {
    const { jobId } = await seed();
    const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'contact', identifier: RONIT }));
    expect(plan.refusals).toEqual([]);
    expect(plan.jobIds).toContain(jobId);

    // The scheduler wakes it into a live phase after the preview was shown
    // but before the owner confirmed the erasure.
    for (const to of ['understand', 'plan', 'execute'] as const) {
      await withBusiness(BUSINESS, (db) => transition(db, jobId, { to, actor: 'orchestrator', reason: 'woke mid-flight' }));
    }

    await expect(withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan))).rejects.toBeInstanceOf(ErasureRefusedError);

    const memories = await testDb().query('SELECT 1 FROM memories WHERE business_id=$1', [BUSINESS]);
    expect(memories.rows).toHaveLength(1);
    const auth = await testDb().query('SELECT 1 FROM job_authorizations WHERE job_id=$1', [jobId]);
    expect(auth.rows).toHaveLength(1);
  });

  /**
   * N1 / Residual 2 (fix round 2): C1's fix only closed the reverse direction
   * for a `document` anchor. A `contact` anchor that closes *forward* to a
   * shared document has the identical gap the other way around: the explicit
   * `DELETE FROM proposals` was scoped to `job_id = ANY(jobIds)`, so a SECOND
   * job's proposal on the SAME reading — one `document_readings` row cascades
   * onto every proposal that cites it — was neither previewed nor credited to
   * the statement that actually destroyed it via cascade. `job_id IS NULL`
   * (a legacy proposal predating migration 018) fails that same `job_id =
   * ANY(...)` test identically, so one fix (scoping `proposals` by
   * `reading_id` through the erased documents as well as by `job_id`) closes
   * both gaps at once.
   *
   * Two DIFFERENT jobs propose against the SAME reading — the documented
   * expected state: readings dedupe by `(business_id, document_id,
   * brief_hash, prompt_version, provenance)` and proposals deliberately do
   * not, and `conductPendingDocuments` opens a fresh job per document per
   * pass. Only `jobA` is reachable from the contact; `jobB` is not swept into
   * `jobIds` (erasing a contact must not sweep in an unrelated job's whole
   * record), but its proposal on the shared reading is still about to be
   * destroyed the moment `document_readings` is deleted, and the preview and
   * the executor must both say so.
   */
  it('a contact anchor that reaches a shared reading counts every proposal on it, not just its own job’s', async () => {
    const jobA = await bareJob('shared-reading-a');
    await testDb().query(
      `INSERT INTO job_authorizations (business_id, job_id, action_class, recipients)
       VALUES ($1, $2, 'email.reply', ARRAY[$3])`,
      [BUSINESS, jobA, RONIT],
    );
    const jobB = await bareJob('shared-reading-b'); // unrelated to RONIT anywhere

    const documentId = `DOC-${ulid()}`;
    await insertDocument(documentId, `nowhere/${documentId}.txt`);
    const readingId = `READ-${ulid()}`;
    await insertReading(readingId, documentId, 'hash-n1-contact');
    const proposalA = `PROP-${ulid()}`;
    await insertProposal(proposalA, readingId, jobA);
    const proposalB = `PROP-${ulid()}`;
    await insertProposal(proposalB, readingId, jobB);

    const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'contact', identifier: RONIT }));
    expect(plan.jobIds).toContain(jobA);
    expect(plan.jobIds).not.toContain(jobB);
    expect(plan.documentIds).toContain(documentId);

    const proposalsItem = plan.items.find((item) => item.table === 'proposals');
    expect(proposalsItem?.count).toBe(2);

    const outcome = await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));
    const deletedProposals = outcome.deleted.find((item) => item.table === 'proposals');
    expect(deletedProposals?.count).toBe(2);

    const remaining = await testDb().query('SELECT 1 FROM proposals WHERE reading_id=$1', [readingId]);
    expect(remaining.rows).toHaveLength(0);
  });

  /**
   * N1's "cover it too" for the `window` anchor: same shared-reading shape,
   * reached via a job found by creation time instead of by contact.
   */
  it('a window anchor that reaches a shared reading counts every proposal on it, not just its own job’s', async () => {
    const jobA = await bareJob('window-shared-reading-a');
    const jobB = await bareJob('window-shared-reading-b');

    const documentId = `DOC-${ulid()}`;
    await insertDocument(documentId, `nowhere/${documentId}.txt`);
    const readingId = `READ-${ulid()}`;
    await insertReading(readingId, documentId, 'hash-n1-window');
    const proposalA = `PROP-${ulid()}`;
    await insertProposal(proposalA, readingId, jobA);
    const proposalB = `PROP-${ulid()}`;
    await insertProposal(proposalB, readingId, jobB);

    // Real-clock creation times land within milliseconds of each other, so a
    // window couldn't otherwise separate them deterministically. Stamped
    // apart by an hour so the window below can be built to include jobA and
    // exclude jobB unambiguously — the point of this test is the shared
    // reading, not the window boundary arithmetic.
    const jobATime = new Date('2026-01-01T00:00:00.000Z');
    const jobBTime = new Date('2026-01-01T01:00:00.000Z');
    await testDb().query('UPDATE jobs SET created_at=$2 WHERE job_id=$1', [jobA, jobATime.toISOString()]);
    await testDb().query('UPDATE jobs SET created_at=$2 WHERE job_id=$1', [jobB, jobBTime.toISOString()]);

    const fromIso = new Date(jobATime.getTime() - 1000).toISOString();
    const toIso = new Date(jobATime.getTime() + 1000).toISOString();

    const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'window', fromIso, toIso }));
    expect(plan.jobIds).toContain(jobA);
    expect(plan.jobIds).not.toContain(jobB);
    expect(plan.documentIds).toContain(documentId);

    const proposalsItem = plan.items.find((item) => item.table === 'proposals');
    expect(proposalsItem?.count).toBe(2);

    const outcome = await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));
    const deletedProposals = outcome.deleted.find((item) => item.table === 'proposals');
    expect(deletedProposals?.count).toBe(2);

    const remaining = await testDb().query('SELECT 1 FROM proposals WHERE reading_id=$1', [readingId]);
    expect(remaining.rows).toHaveLength(0);
  });

  /**
   * The orphan shapes — a row whose `job_id` is NULL, in the two tables that
   * allow one.
   *
   * `approval_requests.job_id` is TEXT with no NOT NULL and no foreign key
   * (001_spine.sql), and the production path that produces the shape is real:
   * `GateContext.jobId` is `string | null`, `evaluateToolCall` writes
   * `jobId: ctx.jobId ?? null` into `enqueueApproval`, and `gate-hook.ts`
   * carries the same nullable id for the SDK path that has no job row. Such a
   * card holds the recipient address and the whole message body in `summary`,
   * `detail` and `proposed_input`, and it closes over to no job at all — so
   * nothing scoped by `job_id = ANY(...)` can ever reach it. Before this, the
   * plan did not even LIST it: the search found it and the `job_id IS NOT
   * NULL` filter discarded it. Silence plus survival, which is the worst
   * shape of this branch's recurring family.
   *
   * `proposals.job_id` became nullable in migration 018 and `ON DELETE SET
   * NULL` still produces one. That side is already correct — it is reached
   * through `reading_id` — but nothing named it, which is exactly the reason
   * to name it: a test that says "a row with a NULL job id still gets erased"
   * makes the next reader ask the same question about the next table.
   *
   * Both halves assert the same thing twice, deliberately: the plan LISTS the
   * row (count > 0) and the executor DELETES it. Listing without deleting is
   * the failure this is here for.
   */
  describe('a row whose job_id is NULL', () => {
    /** An approval card with no job behind it, carrying the anchor verbatim. */
    async function orphanApproval(identifier: string): Promise<string> {
      const approvalId = `AP-${ulid()}`;
      await testDb().query(
        `INSERT INTO approval_requests
           (approval_id, business_id, job_id, action_class, summary, detail, risk,
            proposed_tool, proposed_input, input_hash, expires_at)
         VALUES ($1, $2, NULL, 'email.reply', $3, $4, '{}', 'mail.send', $5, $6, $7)`,
        [
          approvalId,
          BUSINESS,
          `שליחת מייל אל ${identifier}`,
          `הגוף המלא של ההודעה אל ${identifier}`,
          JSON.stringify({ to: identifier, body: `שלום ${identifier}` }),
          `hash-${approvalId}`,
          new Date(Date.now() + 3600_000).toISOString(),
        ],
      );
      return approvalId;
    }

    const countOf = (plan: ErasurePlan, table: string, action: 'delete' | 'scrub'): number =>
      plan.items.find((item) => item.table === table && item.action === action)?.count ?? 0;

    it('an orphan approval_requests row is listed by a contact plan and deleted by the executor', async () => {
      const mine = await orphanApproval(RONIT);
      const theirs = await orphanApproval('avi@gamma-lift.example');

      const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'contact', identifier: RONIT }));

      // Listed. Without this the owner confirms a preview that never
      // mentioned the row holding the address and the message body.
      expect(countOf(plan, 'approval_requests', 'delete')).toBe(1);

      await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));

      const survivors = await testDb().query<{ approval_id: string }>(
        'SELECT approval_id FROM approval_requests WHERE business_id=$1',
        [BUSINESS],
      );
      // The other direction in the same assertion: a predicate that swept
      // every orphan card would fail here, not pass.
      expect(survivors.rows.map((r) => r.approval_id)).toEqual([theirs]);
      expect(survivors.rows.map((r) => r.approval_id)).not.toContain(mine);
    });

    /**
     * The identifier the fix round itself got wrong (fix round 2, F1).
     *
     * `_` is an ordinary character in an email local part and a WILDCARD to
     * `LIKE`. `likeLiteral` prefixes it with a backslash, which only means
     * anything if the statement declares an escape character — and the new
     * predicate's `ESCAPE '\\'` was written with a single backslash inside a
     * template literal, where `\\'` collapses to `'`. Postgres therefore
     * received `ESCAPE ''`, which disables escape processing entirely, so the
     * escaped pattern matched nothing and the orphan card survived exactly as
     * it had before the fix.
     *
     * Written as the identifier-shaped case rather than as an assertion about
     * the SQL text, so what is locked in is that an ordinary address is found
     * — not a backslash count somebody can get right by accident again.
     */
    it('finds an orphan card for an identifier carrying a LIKE wildcard', async () => {
      const underscored = 'dana_cohen@beta-log.example';
      const mine = await orphanApproval(underscored);
      // Differs from the anchor only where the wildcard sits, so a predicate
      // that stopped escaping would sweep this one in too and fail here.
      const theirs = await orphanApproval('danaXcohen@beta-log.example');

      const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'contact', identifier: underscored }));

      expect(countOf(plan, 'approval_requests', 'delete')).toBe(1);

      await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));

      const survivors = await testDb().query<{ approval_id: string }>(
        'SELECT approval_id FROM approval_requests WHERE business_id=$1',
        [BUSINESS],
      );
      expect(survivors.rows.map((r) => r.approval_id)).toEqual([theirs]);
      expect(survivors.rows.map((r) => r.approval_id)).not.toContain(mine);
    });

    it('an orphan approval_requests row created inside a window is listed and deleted', async () => {
      const inside = await orphanApproval(RONIT);
      const outside = await orphanApproval('avi@gamma-lift.example');
      await testDb().query(
        `UPDATE approval_requests SET created_at = now() - interval '30 days' WHERE approval_id = $1`,
        [outside],
      );

      const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, {
          kind: 'window',
          fromIso: new Date(Date.now() - 3600_000).toISOString(),
          toIso: new Date(Date.now() + 3600_000).toISOString(),
        }));

      expect(countOf(plan, 'approval_requests', 'delete')).toBe(1);

      await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));

      const survivors = await testDb().query<{ approval_id: string }>(
        'SELECT approval_id FROM approval_requests WHERE business_id=$1',
        [BUSINESS],
      );
      expect(survivors.rows.map((r) => r.approval_id)).toEqual([outside]);
      expect(survivors.rows.map((r) => r.approval_id)).not.toContain(inside);
    });

    /**
     * What holds the window arm inside the `job_id IS NULL` guard (fix round
     * 2, review (b)).
     *
     * A card that HAS a job is reached through that job or not at all — and
     * if the owner kept that job, it is kept with it. The window arm is
     * nested inside the orphan guard for exactly that reason, and nothing
     * would have caught it being lifted out: this is a card whose own
     * `created_at` falls inside the window while the job it belongs to was
     * created a month earlier, so only an unguarded window arm reaches it.
     */
    it('leaves a card whose job is outside the window, even though the card is inside it', async () => {
      const jobId = await bareJob('older-than-the-window');
      await testDb().query(
        `UPDATE jobs SET created_at = now() - interval '30 days' WHERE job_id = $1`,
        [jobId],
      );
      const approvalId = `AP-${ulid()}`;
      await testDb().query(
        `INSERT INTO approval_requests
           (approval_id, business_id, job_id, action_class, summary, detail, risk,
            proposed_tool, proposed_input, input_hash, expires_at)
         VALUES ($1, $2, $3, 'email.reply', 'x', 'x', '{}', 'mail.send', '{}', 'hw', $4)`,
        [approvalId, BUSINESS, jobId, new Date(Date.now() + 3600_000).toISOString()],
      );

      const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, {
          kind: 'window',
          fromIso: new Date(Date.now() - 3600_000).toISOString(),
          toIso: new Date(Date.now() + 3600_000).toISOString(),
        }));

      expect(plan.jobIds).not.toContain(jobId);
      expect(countOf(plan, 'approval_requests', 'delete')).toBe(0);

      await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));

      const survivors = await testDb().query('SELECT 1 FROM approval_requests WHERE approval_id=$1', [
        approvalId,
      ]);
      expect(survivors.rows).toHaveLength(1);
    });

    it('an orphan proposals row on an erased reading is listed and deleted', async () => {
      const documentId = `DOC-${ulid()}`;
      await insertDocument(documentId, `nowhere/${documentId}.txt`);
      const readingId = `READ-${ulid()}`;
      await insertReading(readingId, documentId, `brief-${ulid()}`);
      const orphanProposal = `PROP-${ulid()}`;
      await insertProposal(orphanProposal, readingId, null);

      const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'document', documentId }));

      expect(countOf(plan, 'proposals', 'delete')).toBe(1);

      await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));

      const rows = await testDb().query('SELECT 1 FROM proposals WHERE proposal_id=$1', [
        orphanProposal,
      ]);
      expect(rows.rows).toHaveLength(0);
    });
  });

  /**
   * Spec §5.1.1's one conditional: `approval_requests` is deleted **unless a
   * signature points at it, and then it is scrubbed**.
   *
   * A signature says "this person, at this time, THROUGH THIS APPROVAL,
   * accepted the document". Deleting the approval out from under it leaves
   * the one row recording a human act pointing at nothing — the same ethic
   * migration 020 already encodes by making the signature survive its
   * document's deletion with `ON DELETE RESTRICT`. The content still goes;
   * the row stays.
   *
   * The document behind the signature is deliberately one the anchor does NOT
   * reach, so the signed-document refusal is not what this measures.
   */
  describe('an approval a signature points at', () => {
    async function approvalFor(jobId: string | null, identifier: string): Promise<string> {
      const approvalId = `AP-${ulid()}`;
      await testDb().query(
        `INSERT INTO approval_requests
           (approval_id, business_id, job_id, action_class, summary, detail, risk,
            proposed_tool, proposed_input, input_hash, expires_at, edited_input,
            decision_note, diff_vs_norm, artifacts)
         VALUES ($1, $2, $3, 'email.reply', $4, $5, $6, 'mail.send', $7, $8, $9, $10, $11, $12, $13)`,
        [
          approvalId,
          BUSINESS,
          jobId,
          `שליחת מייל אל ${identifier}`,
          `הגוף המלא אל ${identifier}`,
          JSON.stringify({ band: 'sensitive', note: identifier }),
          JSON.stringify({ to: identifier }),
          `hash-${approvalId}`,
          new Date(Date.now() + 3600_000).toISOString(),
          JSON.stringify({ to: identifier, body: identifier }),
          `הבעלים כתב: ${identifier}`,
          `חריגה לעומת ${identifier}`,
          JSON.stringify([{ name: identifier }]),
        ],
      );
      return approvalId;
    }

    it('is scrubbed and kept, while an unsigned one beside it is deleted', async () => {
      const jobId = await bareJob(`מייל אל ${RONIT}`);
      const signedApproval = await approvalFor(jobId, RONIT);
      const unsignedApproval = await approvalFor(jobId, RONIT);

      // A document the contact anchor cannot reach, so the signed-DOCUMENT
      // refusal never fires and what is measured here is the approval branch.
      const elsewhere = `DOC-${ulid()}`;
      await insertDocument(elsewhere, `nowhere/${elsewhere}.txt`);
      await withBusiness(BUSINESS, (bdb) => recordSignature(
        bdb,
        {
          signatureId: `SIG-${ulid()}`,
          documentId: elsewhere,
          signedSha256: 'd'.repeat(64),
          approvalId: signedApproval,
          signedBy: 'owner',
        }
      ));

      const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'contact', identifier: RONIT }));
      expect(plan.refusals).toEqual([]);

      // The preview says both things, separately: one row goes, one is emptied.
      const item = (action: 'delete' | 'scrub'): number =>
        plan.items.find((i) => i.table === 'approval_requests' && i.action === action)?.count ?? 0;
      expect(item('delete')).toBe(1);
      expect(item('scrub')).toBe(1);

      await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));

      const rows = await testDb().query<{
        approval_id: string;
        summary: string;
        detail: string;
        proposed_input: unknown;
        edited_input: unknown;
        decision_note: string | null;
        diff_vs_norm: string | null;
        artifacts: unknown;
        risk: unknown;
      }>(
        `SELECT approval_id, summary, detail, proposed_input, edited_input,
                decision_note, diff_vs_norm, artifacts, risk
           FROM approval_requests WHERE business_id = $1`,
        [BUSINESS],
      );

      // The unsigned one is gone; the signed one is still there.
      expect(rows.rows.map((r) => r.approval_id)).toEqual([signedApproval]);
      expect(rows.rows.map((r) => r.approval_id)).not.toContain(unsignedApproval);

      // And it holds nothing to read. Every content column spec §5.1 names.
      const kept = rows.rows[0];
      if (kept === undefined) throw new Error('unreachable');
      for (const value of [
        kept.summary,
        kept.detail,
        JSON.stringify(kept.proposed_input),
        JSON.stringify(kept.edited_input),
        kept.decision_note ?? '',
        kept.diff_vs_norm ?? '',
        JSON.stringify(kept.artifacts),
        JSON.stringify(kept.risk),
      ]) {
        expect(value).not.toContain(RONIT);
      }

      // The signature itself survives, still pointing at a row that exists.
      const signature = await testDb().query('SELECT 1 FROM signatures WHERE approval_id = $1', [
        signedApproval,
      ]);
      expect(signature.rows).toHaveLength(1);
    });
  });

  /**
   * A signature that appears AFTER the preview was built (final review, N8).
   *
   * `signatures.document_id` is `ON DELETE RESTRICT` since migration 020, so
   * the executor's `DELETE FROM documents` raises a foreign-key error and the
   * transaction rolls back — which is correct, and nothing is destroyed. What
   * was wrong is what the owner saw: the error travelled up as an unknown
   * failure and `handleEraseConfirm` re-threw it to `renderServerError`, so a
   * 500 stood in for the sentence spec §7.1 wrote for exactly this case.
   *
   * The plan-time refusal cannot close this window: it reads `signatures`
   * before the owner clicks. Only the constraint itself is authoritative, so
   * the constraint's own error is what gets translated.
   */
  it('refuses, rather than failing, when a document is signed after the preview', async () => {
    const jobId = await bareJob('signed-mid-flight');
    const documentId = `DOC-${ulid()}`;
    await insertDocument(documentId, `nowhere/${documentId}.txt`);
    await testDb().query(
      `INSERT INTO document_artifacts (business_id, document_id, ordinal, kind, content)
       VALUES ($1, $2, 0, 'text', '{}')`,
      [BUSINESS, documentId],
    );

    const plan: ErasurePlan = {
      anchor: { kind: 'document', documentId },
      jobIds: [jobId],
      documentIds: [documentId],
      memoryIds: [],
      digestIds: [],
      draftIds: [],
      mailIds: [],
      ledgerItemIds: [],
      ledgerRuleIds: [],
      colleagueIds: [],
      setupPackageMatched: false,
      productionIds: [],
      savedCopies: [],
      calendarEventsKept: [],
      externalEventIds: [],
      contactSuggestionIds: [],
      webRunIds: [],
      externalSystemsKept: [],
        descriptionMentionsContact: false,
        topicMentionsContact: false,
      filesNotDeleted: [],
      filePaths: [],
      items: [],
      excluded: [],
      refusals: [],
    };

    // Between the preview and the confirm.
    await withBusiness(BUSINESS, (bdb) => recordSignature(
      bdb,
      {
        signatureId: `SIG-${ulid()}`,
        documentId,
        signedSha256: 'f'.repeat(64),
        approvalId: `AP-${ulid()}`,
        signedBy: 'owner',
      }
    ));

    let caught: unknown;
    try {
      await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));
    } catch (error) {
      caught = error;
    }

    // A refusal the screen knows how to render, not an unknown failure.
    expect(caught).toBeInstanceOf(ErasureRefusedError);
    expect((caught as ErasureRefusedError).kind).toBe('signed_document');

    // And nothing was destroyed: the rollback held, on a row the statement
    // order had already deleted before reaching `documents`.
    const artifacts = await testDb().query('SELECT 1 FROM document_artifacts WHERE document_id=$1', [
      documentId,
    ]);
    expect(artifacts.rows).toHaveLength(1);
    const documents = await testDb().query('SELECT 1 FROM documents WHERE document_id=$1', [
      documentId,
    ]);
    expect(documents.rows).toHaveLength(1);
  });

  /**
   * I3 (round 1 residual, now closed): an `appendAudit` failure after the
   * database transaction and file deletions have already committed must not
   * be reported as though nothing happened. Same forced-failure harness as
   * `src/governance/killswitch.test.ts` (a real BEFORE INSERT trigger on
   * `audit_log`, self-installed and self-removed) — CLAUDE.md explicitly
   * sanctions disabling/restoring `audit_log` triggers from a test, and this
   * one only ever fires on `kind = 'erasure'`, so it cannot affect any other
   * audit write in the same run.
   */
  describe('appendAudit failure after the erasure has already committed', () => {
    afterEach(async () => {
      await removeAuditFailureTrigger();
    });

    it('throws ErasureAuditUnrecordedError carrying the real, completed outcome', async () => {
      await installAuditFailureTrigger();
      const { jobId } = await seed();
      const plan = await withBusiness(BUSINESS, (bdb) => buildErasurePlan(bdb, { kind: 'contact', identifier: RONIT }));

      let caught: unknown;
      try {
        await withBusiness(BUSINESS, (bdb) => executeErasure(bdb, plan));
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ErasureAuditUnrecordedError);
      const typedError = caught as ErasureAuditUnrecordedError;
      expect(typedError.erased).toBe(true);
      expect(typedError.cause).toBeInstanceOf(Error);
      expect((typedError.cause as Error).message).toContain('forced erasure audit failure');

      // The erasure itself is unconditionally done: real counts on the error,
      // and the rows are actually gone — the failure is only in the log.
      const total = typedError.outcome.deleted.reduce((sum, item) => sum + item.count, 0);
      expect(total).toBeGreaterThan(0);
      const memories = await testDb().query('SELECT 1 FROM memories WHERE business_id=$1', [BUSINESS]);
      expect(memories.rows).toHaveLength(0);
      const auth = await testDb().query('SELECT 1 FROM job_authorizations WHERE job_id=$1', [jobId]);
      expect(auth.rows).toHaveLength(0);

      // And genuinely no audit row: the append failed for real, not a retry
      // swallowing the error.
      const rows = await testDb().query(`SELECT 1 FROM audit_log WHERE business_id=$1 AND kind='erasure'`, [BUSINESS]);
      expect(rows.rows).toHaveLength(0);
    });
  });
});

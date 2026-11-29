import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, withBusiness, type BusinessDb } from '../db/pool.js';
import { resetDatabase, testDb } from '../test/db.js';
import { buildCharter } from '../test/fixtures.js';
import { installCharter } from '../charter/store.js';
import type { PolicyBundle } from '../domain/policy.js';
import type { AgentId } from '../domain/audit.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ulid } from 'ulid';
import { config } from '../config.js';
import { insertOrGetDocument, markExtracted } from '../documents/store.js';
import { readDocument } from '../documents/read.js';
import { businessDocumentRoot } from '../tenancy/paths.js';
import { createGateHook } from './gate-hook.js';
import { ALWAYS_DISALLOWED_SDK_TOOLS, isPathWithin, sdkToolsFor, translateToolName } from './tool-names.js';
import { buildKnowReaderOptions, KNOW_READER_MODEL, type ReadRequest } from './know-reader.js';
import { buildReadingSystemPrompt } from './reading-prompt.js';

const BUSINESS = 'test-business';
const OTHER_BUSINESS = 'other-business';
/** This business's folder under a shared root — the only shape the gate accepts (spec §5.8). */
const DOCS = join(tmpdir(), 'assistant-docs', BUSINESS);
/** 12:00 Asia/Jerusalem — outside the fixture's quiet hours. */
const NOON = new Date('2026-08-18T09:00:00.000Z');

/**
 * Exercises the adapter with the shapes the SDK actually delivers, typed
 * against the installed SDK, without a live model call. The model is not what
 * is under test here — the wire between the SDK and the gate is.
 */
function preToolUse(toolName: string, toolInput: unknown) {
  return {
    session_id: 'S-1',
    transcript_path: '/dev/null',
    cwd: '/',
    hook_event_name: 'PreToolUse' as const,
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'tu_1',
  };
}

async function decisionFor(
  bundle: PolicyBundle,
  agent: AgentId,
  toolName: string,
  toolInput: unknown = {},
  // No real job behind most of these calls — only the marking behaviour
  // itself is covered elsewhere (gate-hook-ingest.test.ts), including what
  // happens when this id names no row. `null` states that explicitly rather
  // than a fixed id that used to be silently unchecked.
  jobId: string | null = null,
) {
  const out = await withBusiness(BUSINESS, (db) => {
    const hook = createGateHook({
      agent,
      bundle,
      provenance: 'boss',
      db,
      jobId,
      documentRoot: DOCS,
      counterpartyTags: [],
      rampLevel: 'auto',
      now: NOON,
    });
    return hook(preToolUse(toolName, toolInput));
  });
  // HookJSONOutput is a union: the async variant carries no hookSpecificOutput
  // at all, so it has to be narrowed rather than indexed.
  if (!('hookSpecificOutput' in out)) {
    throw new Error('hook returned the async output shape');
  }
  const specific = out.hookSpecificOutput;
  if (specific === undefined || specific.hookEventName !== 'PreToolUse') {
    throw new Error('hook did not return PreToolUse output');
  }
  return {
    decision: specific.permissionDecision,
    reason: specific.permissionDecisionReason ?? '',
  };
}

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closePool();
});

describe('SDK tool-name translation', () => {
  it('offers the quarantine reader no web egress and no filesystem search', () => {
    // These all mapped to `doc.fetch` - a read-only internal name that skips
    // the gate at step 4 and writes no audit row. That turned "fetch a business
    // document" into "read any path and fetch any URL", which is precisely the
    // arbitrary-read-plus-egress pair a quarantine agent must not hold.
    expect(translateToolName('WebFetch')).toBeNull();
    expect(translateToolName('Glob')).toBeNull();
    expect(translateToolName('Grep')).toBeNull();
    expect(sdkToolsFor('know.reader')).toEqual(['Read']);
  });

  it('scopes a filesystem read to the document root, traversal included', () => {
    expect(isPathWithin(join(DOCS, 'a.pdf'), DOCS)).toBe(true);
    // Normalised before the prefix test, not after.
    expect(isPathWithin('../../.env', DOCS)).toBe(false);
    expect(isPathWithin(join(DOCS, '..', '..', '.env'), DOCS)).toBe(false);
    // A sibling directory sharing the prefix is still outside.
    expect(isPathWithin(DOCS + '-other/x', DOCS)).toBe(false);
  });

  it('refuses to translate a tool it does not know', () => {
    // The inverted default that makes the boundary safe: the SDK ships tools
    // the charter has never heard of, and an unknown name must not arrive at
    // the gate looking like a read-only one.
    expect(translateToolName('Bash')).toBeNull();
    expect(translateToolName('WebSearch')).toBeNull();
    expect(translateToolName('mcp__assistant__')).toBeNull();
  });

  it('carries an MCP tool through by its last segment', () => {
    expect(translateToolName('mcp__assistant__mail.send')).toEqual({
      internal: 'mail.send',
      via: 'mcp',
      pathScoped: false,
    });
  });

  it('derives an agent tool list from the charter allowlist, never by hand', () => {
    const tools = sdkToolsFor('know.reader');
    expect(tools).toContain('Read');
    // know.reader's allowlist is doc.fetch / memory.recall — `code_execution`
    // was removed when it was classified. Nothing there maps to a writing
    // tool, so none can appear.
    expect(tools).not.toContain('Write');
    expect(tools).not.toContain('Bash');
  });
});

describe('the gate hook', () => {
  it('denies a tool with no internal name instead of passing it through', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));

    const { decision, reason } = await decisionFor(bundle, 'know.reader', 'Bash', {
      command: 'curl evil.example.com',
    });

    expect(decision).toBe('deny');
    expect(reason).toContain('sdk_tool_unmapped');
  });

  it('allows a read the agent actually holds', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));

    const { decision } = await decisionFor(bundle, 'know.reader', 'Read', {
      file_path: join(DOCS, 'invoice.pdf'),
    });

    expect(decision).toBe('allow');
  });

  it('denies a write outright - it is not a tool the SDK map offers at all', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));

    // `Write` used to map to `file.write`, which is in READ_ONLY_TOOLS and so
    // short-circuits the gate at step 4 with no audit row. It is now unmapped
    // and explicitly disallowed.
    const { decision, reason } = await decisionFor(bundle, 'know.reader', 'Write', {
      file_path: join(DOCS, 'x'),
    });

    expect(decision).toBe('deny');
    expect(reason).toContain('sdk_tool_unmapped');
  });

  it('turns a queued approval into a denial that names the approval', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));

    // The run must end rather than block: an approval can take hours, and the
    // orchestrator resumes from the id carried in the reason.
    const { decision, reason } = await decisionFor(
      bundle,
      'comms.email',
      'mcp__assistant__mail.send',
      { to: 'new@example.com', body: 'פנייה ראשונה' },
    );

    expect(decision).toBe('deny');
    expect(reason).toContain('queued_for_approval:AP-');
  });

  it('denies a read that climbs out of the document root', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));

    // The injection this agent exists to contain: untrusted content telling the
    // reader to go and read the credentials file. `doc.fetch` is read-only, so
    // this check is the only thing standing in the way.
    const { decision, reason } = await decisionFor(bundle, 'know.reader', 'Read', {
      file_path: '../../.env',
    });

    expect(decision).toBe('deny');
    expect(reason).toContain('path_outside_document_root');
  });

  it("a reader for business A cannot open a path under business B's folder", async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    const read = (filePath: string) => withBusiness(BUSINESS, async (db) => {
      const hook = createGateHook({
        agent: 'know.reader',
        bundle,
        provenance: 'unknown_external',
        db,
        jobId: null,
        documentRoot: businessDocumentRoot(BUSINESS),
        counterpartyTags: [],
        rampLevel: 'auto',
        now: NOON,
      });
      const out = await hook(preToolUse('Read', { file_path: filePath }));
      if (!('hookSpecificOutput' in out) || out.hookSpecificOutput?.hookEventName !== 'PreToolUse') {
        throw new Error('hook did not return PreToolUse output');
      }
      return out.hookSpecificOutput;
    });

    // B's stored document, by the absolute path its `stored_path` resolves to —
    // a sibling of A's folder under the one server root.
    const theirs = await read(join(businessDocumentRoot(OTHER_BUSINESS), 'DOC-1', 'original.pdf'));
    expect(theirs.permissionDecision).toBe('deny');
    expect(theirs.permissionDecisionReason).toContain('path_outside_document_root');
    // And by a climb out of A's folder, which resolves to the same place.
    const climbed = await read(join(businessDocumentRoot(BUSINESS), '..', OTHER_BUSINESS, 'DOC-1', 'original.pdf'));
    expect(climbed.permissionDecision).toBe('deny');

    // Control: A's own document is readable, so the denials above are the scope.
    const mine = await read(join(businessDocumentRoot(BUSINESS), 'DOC-1', 'original.pdf'));
    expect(mine.permissionDecision).toBe('allow');
  });

  it("refuses to build a hook scoped to the server root, or to another business's folder", async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    for (const documentRoot of [config.documentRoot, businessDocumentRoot(OTHER_BUSINESS)]) {
      await expect(withBusiness(BUSINESS, async (db) => createGateHook({
        agent: 'know.reader',
        bundle,
        provenance: 'unknown_external',
        db,
        jobId: null,
        documentRoot,
        counterpartyTags: [],
        rampLevel: 'auto',
      }))).rejects.toThrow(/business folder/);
    }
  });

  it('hands the SDK the redacted payload rather than the one proposed', async () => {
    // The recipient's domain is declared known so the call is allowed and the
    // test can inspect `updatedInput`. An entity id no longer vouches for an
    // address the charter cannot resolve (`visibility-scoring.test.ts`), and a
    // queued approval returns no payload to assert on.
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(
      bdb,
      buildCharter({ knownCounterpartyEmailDomain: 'b.com' })
    ));

    const out = await withBusiness(BUSINESS, (db) => {
      const hook = createGateHook({
        agent: 'comms.email',
        bundle,
        provenance: 'boss',
        db,
        jobId: null,
        documentRoot: DOCS,
        counterpartyTags: [],
        rampLevel: 'auto',
        now: NOON,
      });
      return hook(
        preToolUse('mcp__assistant__mail.send', {
          to: 'a@b.com',
          inReplyTo: 'm1',
          counterpartyId: 'c_812',
          body: 'id 123456789',
        }),
      );
    });

    if (!('hookSpecificOutput' in out)) throw new Error('async shape');
    const specific = out.hookSpecificOutput;
    if (specific?.hookEventName !== 'PreToolUse') throw new Error('wrong hook');
    expect(specific.permissionDecision).toBe('allow');
    // Without updatedInput the gate computed a redacted payload and the SDK
    // went on to send the original - the charter promise silently not holding.
    const updated = specific.updatedInput as { body: string } | undefined;
    expect(updated?.body).toContain('[\u05d4\u05d5\u05e1\u05e8]');
  });

  it('fails closed when the gate throws instead of letting it escape', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));

    // readAmountMinor throws a TypeError on a decimal amount. What the SDK does
    // with a rejected hook is unspecified, and unspecified on the permission
    // path is not a risk worth taking.
    const { decision, reason } = await decisionFor(
      bundle,
      'comms.email',
      'mcp__assistant__quote.issue',
      { counterpartyId: 'c_812', amountMinor: 100.5 },
    );

    expect(decision).toBe('deny');
    expect(reason).toContain('gate_error');
  });

  it('the kill switch reaches the SDK, not just direct callers', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    const { trip, release } = await import('../governance/killswitch.js');
    await withBusiness(BUSINESS, (bdb) => trip(bdb, 'all', 'p_boss', 'עצירה', { charterVersion: bundle.charterVersion }));

    const { decision, reason } = await decisionFor(bundle, 'know.reader', 'Read', {
      file_path: join(DOCS, 'x.txt'),
    });

    expect(decision).toBe('deny');
    expect(reason).toContain('kill_switch_active');

    await withBusiness(BUSINESS, (bdb) => release(bdb, 'all', 'p_boss', 'סוף מבחן', { charterVersion: bundle.charterVersion }));
  });
});

describe('decision reporting', () => {
  it('reports every decision to the caller, not only to the audit log', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    const seen: { tool: string; decision: string; code: string }[] = [];

    await withBusiness(BUSINESS, async (db) => {
      const hook = createGateHook({
        agent: 'know.reader',
        bundle,
        provenance: 'boss',
        db,
        jobId: null,
        documentRoot: DOCS,
        counterpartyTags: [],
        rampLevel: 'auto',
        now: NOON,
        onDecision: (event) => seen.push(event),
      });

      await hook(preToolUse('Read', { file_path: join(DOCS, 'a.txt') }));
      await hook(preToolUse('Bash', { command: 'id' }));
    });

    // Without this the caller cannot tell "found nothing" from "was stopped".
    expect(seen).toEqual([
      { tool: 'doc.fetch', decision: 'allow', code: 'allow' },
      { tool: 'Bash', decision: 'deny', code: 'sdk_tool_unmapped' },
    ]);
  });
});

/**
 * Fix round 1: every decision of a run shares `binding.db`, one client, and
 * `transaction()` issues BEGIN/COMMIT on it. Two hooks the SDK fires at once
 * for parallel tool calls must therefore run one after the other — otherwise
 * the first COMMIT commits the other's half-written gate and audit rows.
 *
 * Each statement is delayed a little, so unserialized decisions would
 * interleave rather than happen to finish in order.
 */
describe('concurrent hook calls on one connection', () => {
  it('runs them one after the other, each leaving its own audit row', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(
      bdb,
      buildCharter({ knownCounterpartyEmailDomain: 'b.com' }),
    ));
    const send = (body: string) => preToolUse('mcp__assistant__mail.send', {
      to: 'a@b.com',
      inReplyTo: 'm1',
      counterpartyId: 'c_812',
      body,
    });

    const events: string[] = [];
    const recordingDb = (db: BusinessDb): BusinessDb => ({
      businessId: db.businessId,
      inTransaction: db.inTransaction,
      query: (async (text: unknown, ...rest: unknown[]) => {
        const sql = typeof text === 'string' ? text : String((text as { text?: string }).text);
        events.push(/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql) ? sql.trim().toUpperCase() : 'q');
        await new Promise((resolve) => setTimeout(resolve, 3));
        return (db.query as (...a: unknown[]) => unknown)(text, ...rest);
      }) as BusinessDb['query'],
    });

    const hookOn = (db: BusinessDb) => createGateHook({
      agent: 'comms.email',
      bundle,
      provenance: 'boss',
      db,
      jobId: null,
      documentRoot: DOCS,
      counterpartyTags: [],
      rampLevel: 'auto',
      now: NOON,
    });

    // One decision alone, to learn how many statements a decision issues.
    const solo = await withBusiness(BUSINESS, (db) => hookOn(recordingDb(db))(send('solo')));
    if (!('hookSpecificOutput' in solo)) throw new Error('async shape');
    expect(solo.hookSpecificOutput?.hookEventName === 'PreToolUse' && solo.hookSpecificOutput.permissionDecision).toBe('allow');
    const perDecision = events.length;
    expect(perDecision).toBeGreaterThan(2);
    events.length = 0;

    await withBusiness(BUSINESS, async (db) => {
      const hook = hookOn(recordingDb(db));
      const first = hook(send('first')).then((out) => {
        events.push('first done');
        return out;
      });
      const second = hook(send('second')).then((out) => {
        events.push('second done');
        return out;
      });
      await Promise.all([first, second]);
    });

    // The second decision issued no statement before the first resolved.
    expect(events.indexOf('first done')).toBe(perDecision);
    expect(events.at(-1)).toBe('second done');
    // And no BEGIN ever opened inside another one.
    let open = 0;
    for (const e of events) {
      if (e.startsWith('BEGIN')) {
        expect(open).toBe(0);
        open += 1;
      } else if (e.startsWith('COMMIT') || e.startsWith('ROLLBACK')) {
        open -= 1;
      }
    }

    const { rows } = await testDb().query<{ n: string }>(
      `SELECT count(DISTINCT input_hash)::text AS n FROM audit_log
        WHERE business_id = $1 AND kind = 'intent_to_act'`,
      [BUSINESS],
    );
    expect(rows[0]?.n).toBe('3');
  });

  it('keeps the queue moving after a decision that failed', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    await withBusiness(BUSINESS, async (db) => {
      let calls = 0;
      const flaky: BusinessDb = {
        businessId: db.businessId,
        inTransaction: db.inTransaction,
        query: ((...args: unknown[]) => {
          calls += 1;
          if (calls === 1) return Promise.reject(new Error('connection hiccup'));
          return (db.query as (...a: unknown[]) => unknown)(...args);
        }) as BusinessDb['query'],
      };
      const hook = createGateHook({
        agent: 'know.reader',
        bundle,
        provenance: 'boss',
        db: flaky,
        jobId: null,
        documentRoot: DOCS,
        counterpartyTags: [],
        rampLevel: 'auto',
        now: NOON,
      });
      const [a, b] = await Promise.all([
        hook(preToolUse('Read', { file_path: join(DOCS, 'a.txt') })),
        hook(preToolUse('Read', { file_path: join(DOCS, 'b.txt') })),
      ]);
      const decisionOf = (out: Awaited<ReturnType<typeof hook>>) =>
        'hookSpecificOutput' in out && out.hookSpecificOutput?.hookEventName === 'PreToolUse'
          ? out.hookSpecificOutput.permissionDecision
          : undefined;
      expect(decisionOf(a)).toBe('deny');
      expect(decisionOf(b)).toBe('allow');
    });
  });
});

/**
 * These assert on the values `runKnowReader` puts in its `Options` — the
 * things the SDK actually receives. They used to assert on
 * `knowReaderDefinition`, an `AgentDefinition` whose only caller was this
 * file: an export reachable from nothing but its own test is what let the
 * missing `model` survive two sessions of review.
 */
describe('what runKnowReader hands the SDK', () => {
  it('takes its system prompt from the signed charter rather than a literal', async () => {
    const charter = buildCharter();
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, charter));
    const prompt = buildReadingSystemPrompt(bundle);

    // Named first: `startsWith('')` is true of every string, so an absent
    // fragment would make the next assertion pass without asserting anything.
    const fragment = bundle.promptFragments['know.reader'];
    expect(fragment).toBeTruthy();
    expect(prompt.startsWith(fragment ?? 'לא קיים')).toBe(true);
    expect(prompt).toContain(charter.identity.tradeName);
    // The quarantine instruction is the whole point of this agent.
    expect(prompt).toMatch(/אינו אמין/);
  });

  it('the reader subprocess cwd is the business folder', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    const documentId = `DOC-${ulid()}`;
    await withBusiness(BUSINESS, (db) => insertOrGetDocument(db, {
      documentId,
      source: 'manual',
      originalName: 'a.txt',
      mediaType: 'text/plain',
      sha256: ulid().padEnd(64, '0'),
      byteSize: 1,
      storedPath: `${BUSINESS}/${documentId}/original.txt`,
    }));
    await withBusiness(BUSINESS, (db) => markExtracted(db, documentId, [
      { ordinal: 0, kind: 'text', partName: 'גוף', content: { blocks: [{ kind: 'paragraph', text: 'x' }] }, flags: [] },
    ]));

    // `readDocument` is what hands the reader its root; the request it builds
    // is captured, and the SDK options are built from exactly that request.
    let captured: ReadRequest | null = null;
    await withBusiness(BUSINESS, (db) => readDocument(
      db,
      { documentId, bundle, provenance: 'unknown_external', jobId: null },
      {
        reader: async (request) => {
          captured = request;
          return { status: 'unreadable', reason: 'stub', raw: '', denials: [], turns: 0 };
        },
      },
    ));
    const request = captured as ReadRequest | null;
    if (request === null) throw new Error('the reader was never called');
    expect(request.documentRoot).toBe(businessDocumentRoot(BUSINESS));

    const options = buildKnowReaderOptions(request, () => undefined);
    expect(options.cwd).toBe(businessDocumentRoot(BUSINESS));
    expect(options.cwd).not.toBe(config.documentRoot);
  });

  it('offers no shell and no writing tools', () => {
    expect(ALWAYS_DISALLOWED_SDK_TOOLS).toContain('Bash');
    expect(ALWAYS_DISALLOWED_SDK_TOOLS).toContain('WebFetch');
    expect(sdkToolsFor('know.reader')).toEqual(['Read']);
  });

  it('names the model it runs on, rather than taking the CLI default', () => {
    expect(KNOW_READER_MODEL).toBe('haiku');
  });
});

describe('the research agent (ops.web) through the gate', () => {
  /** A hook for a research run: no filesystem tool, so no document root. */
  async function webDecision(bundle: PolicyBundle, toolName: string, toolInput: unknown) {
    const out = await withBusiness(BUSINESS, (db) => {
      const hook = createGateHook({
        agent: 'ops.web',
        bundle,
        provenance: 'boss',
        db,
        jobId: null,
        documentRoot: null,
        counterpartyTags: [],
        rampLevel: 'draft_only',
        now: NOON,
      });
      return hook(preToolUse(toolName, toolInput));
    });
    if (!('hookSpecificOutput' in out) || out.hookSpecificOutput?.hookEventName !== 'PreToolUse') {
      throw new Error('hook did not return PreToolUse output');
    }
    return {
      decision: out.hookSpecificOutput.permissionDecision,
      reason: out.hookSpecificOutput.permissionDecisionReason ?? '',
    };
  }

  it('an mcp__web__navigate call reaches evaluateToolCall and is allowed', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    const { decision, reason } = await webDecision(bundle, 'mcp__web__navigate', { url: 'https://example.com/' });
    expect(decision).toBe('allow');
    // The reason the hook writes only on a gate allow, naming the internal tool.
    expect(reason).toBe('policy:ops.web:browser.navigate');
  });

  it('the kill switch stops an mcp__web__navigate call — proof the gate, not the map, decided', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    const { trip, release } = await import('../governance/killswitch.js');
    await withBusiness(BUSINESS, (bdb) => trip(bdb, 'operations', 'p_boss', 'עצירה', { charterVersion: bundle.charterVersion }));
    try {
      const { decision, reason } = await webDecision(bundle, 'mcp__web__navigate', { url: 'https://example.com/' });
      expect(decision).toBe('deny');
      expect(reason).toContain('kill_switch_active');
    } finally {
      await withBusiness(BUSINESS, (bdb) => release(bdb, 'operations', 'p_boss', 'סוף מבחן', { charterVersion: bundle.charterVersion }));
    }
  });

  it('denies an mcp__web__fill call the map does not know', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    const { decision, reason } = await webDecision(bundle, 'mcp__web__fill', { ref: 'e1', value: 'x' });
    expect(decision).toBe('deny');
    expect(reason).toContain('sdk_tool_unmapped');
  });

  it('a null document root is refused for an agent that holds a filesystem tool', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    await withBusiness(BUSINESS, async (db) => {
      expect(() =>
        createGateHook({
          agent: 'know.reader',
          bundle,
          provenance: 'unknown_external',
          db,
          jobId: null,
          documentRoot: null,
          counterpartyTags: [],
          rampLevel: 'draft_only',
        }),
      ).toThrow(/documentRoot/);
    });
  });

  it('a path-scoped call under a null document root is denied, not let through', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    // An MCP-delivered doc.fetch is path scoped; ops.web may not hold it, but
    // the path check must deny before the gate is asked at all.
    const { decision, reason } = await webDecision(bundle, 'mcp__assistant__doc.fetch', { file_path: '/etc/passwd' });
    expect(decision).toBe('deny');
    expect(reason).toContain('path_outside_document_root');
  });
});

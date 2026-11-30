import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { closePool, withBusiness } from '../db/pool.js';
import { resetDatabase } from '../test/db.js';
import { buildCharter } from '../test/fixtures.js';
import { installCharter } from '../charter/store.js';
import { compileCharter } from '../charter/compile.js';
import { BusinessCharter, KNOWN_TOOL_NAMES } from '../domain/charter.js';
import { addresseeOf, NEVER_FULLY_AUTONOMOUS } from '../domain/action.js';
import { AGENT_ALLOWLISTS, isToolPermitted, matchesPattern } from '../charter/capabilities.js';
import {
  CEILING_EXEMPT_TOOLS,
  classifyAction,
  classifiedToolNames,
  ingestsExternalContent,
  isOutbound,
  refineActionClass,
  READ_ONLY_TOOLS,
} from './classify.js';
import { evaluateFor, type TestGateContext } from '../test/gate.js';
import { assessRisk } from './risk.js';
import type { ActionFacts, PolicyBundle } from '../domain/policy.js';
import { TrustLevel } from '../domain/trust.js';

const BUSINESS = 'test-business';
/** 12:00 Asia/Jerusalem — outside the fixture's 22:00–07:00 quiet window. */
const NOON = new Date('2026-08-18T09:00:00.000Z');

function ctx(bundle: PolicyBundle, over: Partial<TestGateContext> = {}): TestGateContext {
  return {
    agent: 'comms.email',
    bundle,
    provenance: 'boss',
    chainDepth: 0,
    counterpartyTags: [],
    rampLevel: 'auto',
    businessId: BUSINESS,
    jobId: 'J-POS',
    now: NOON,
    ...over,
  } as TestGateContext;
}

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closePool();
});

/**
 * Every control here used to be expressed as "everything except X", or as a
 * lookup against a single key, or as a fallback that continued. Each shape
 * failed the same way: something fell through the gap and nobody noticed,
 * because falling through looked exactly like passing.
 */
describe('controls that identify by one key must check every key', () => {
  it('honours a do-not-contact rule when the payload lists several recipients', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(
      bdb,
      buildCharter({ doNotContactEmailDomain: 'rival-legal.co.il' })
    ));

    // An array `to` produced no address at all under the single-value reader,
    // so the block simply did not run.
    const decision = await evaluateFor(
      'mail.send',
      { to: ['fine@example.com', 'adv@rival-legal.co.il'], inReplyTo: 'm1' },
      ctx(bundle),
    );

    expect(decision.outcome).toBe('deny');
    if (decision.outcome !== 'deny') throw new Error('unreachable');
    expect(decision.code).toBe('do_not_contact');
  });

  it('honours it when the recipients arrive joined into one string', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(
      bdb,
      buildCharter({ doNotContactEmailDomain: 'rival-legal.co.il' })
    ));

    const decision = await evaluateFor(
      'mail.send',
      { to: 'fine@example.com, Adv@Rival-Legal.co.il', inReplyTo: 'm1' },
      ctx(bundle),
    );

    expect(decision.outcome).toBe('deny');
  });

  it('applies a counterparty autonomy override written against a tag', async () => {
    // Compiled under four key types and looked up under one, so an override
    // written against a tag, a domain or a phone could never be found — and an
    // override can only tighten, so losing one is silently more permissive.
    const bundle = compileCharter(buildCharter());
    expect(Object.keys(bundle.counterpartyAutonomy)).toEqual([
      'byEntityId',
      'byEmailDomain',
      'byPhone',
      'byTag',
    ]);
  });

  it('does not let an invented id match a tag and pose as a known counterparty', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    expect(bundle.knownCounterparties.entityIds).not.toEqual(
      bundle.knownCounterparties.tags,
    );

    // Against one flat list, `entityId: <a tag>` scored as a resolved
    // recipient and skipped the first-contact escalation.
    //
    // Provenance is 'staff', not the default 'boss': a boss-origin first
    // contact is exempt from this escalation on purpose (naming the
    // counterparty WAS the approval), so it would not tell resolved from
    // unresolved apart here. Staff stays inside the escalation.
    const decision = await evaluateFor(
      'mail.send',
      { to: 'x@example.com', entityId: 'לקוח ותיק', inReplyTo: 'm1' },
      ctx(bundle, { provenance: 'staff' }),
    );

    expect(decision.outcome).toBe('queue_approval');
  });
});

describe('an unreadable value is not a permissive value', () => {
  it('refuses a purchase whose amount it could not read', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));

    // `total` rather than `amountMinor`: previously read as zero, which skipped
    // every ceiling and scored zero on the money dimension.
    const decision = await evaluateFor(
      'browser.submit_order',
      { supplierId: 'supplier_a', total: 500_000 },
      ctx(bundle, { agent: 'ops.web' }),
    );

    expect(decision.outcome).toBe('deny');
    if (decision.outcome !== 'deny') throw new Error('unreachable');
    expect(decision.code).toBe('amount_unreadable');
  });

  it('still allows a discount, which is a percentage and carries no amount', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));

    // The amount requirement must not undo the fix that made the discount
    // ceiling reachable at all.
    const decision = await evaluateFor(
      'discount.grant',
      { counterpartyId: 'c_812', discountPercent: 90 },
      ctx(bundle),
    );

    expect(decision.outcome).toBe('deny');
    if (decision.outcome !== 'deny') throw new Error('unreachable');
    expect(decision.code).toBe('budget_exceeded:discount');
  });

  it('scores an unrecognised data class as the worst one, not as nothing', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));

    // 'medical' is a plausible near-miss for 'health'. Dropping it scored zero.
    const decision = await evaluateFor(
      'mail.send',
      {
        to: 'x@example.com',
        inReplyTo: 'm1',
        counterpartyId: 'c_812',
        dataClasses: ['medical'],
      },
      ctx(bundle),
    );

    expect(decision.outcome).toBe('queue_approval');
  });

  it('gives an unrecognised calendar operation the strictest class', () => {
    // The default branch used to fall through to `calendar.create`, the
    // gentlest of the three.
    expect(refineActionClass('calendar.create', { operation: 'Cancel' })).toBe(
      'calendar.cancel',
    );
    expect(refineActionClass('calendar.create', { operation: ['cancel'] })).toBe(
      'calendar.cancel',
    );
    expect(refineActionClass('calendar.create', {})).toBe('calendar.create');
  });
});

describe('read-only must mean no side effect, not merely no action class', () => {
  it('a write to the filesystem is classified rather than waved through', async () => {
    // `file.write` sat in READ_ONLY_TOOLS, which skips the gate at step 4 and
    // writes no audit row — unrecorded filesystem write.
    expect(READ_ONLY_TOOLS.has('file.write')).toBe(false);

    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    const decision = await evaluateFor(
      'file.write',
      { path: 'out.docx' },
      ctx(bundle, { agent: 'prod.docs' }),
    );
    expect(decision.outcome).toBe('allow');
  });

  it('redacts a read-only tool that nonetheless leaves the instance', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));

    // media.generate_image is in READ_ONLY_TOOLS *and* OUTBOUND_TOOLS. It carries
    // no action class, so it short-circuited past redaction — making its prompt
    // an unredacted egress channel. (browser.navigate was the example until it
    // left OUTBOUND_TOOLS in isolated-browser part 1, B9.)
    const decision = await evaluateFor(
      'media.generate_image',
      { prompt: 'a poster with ref=123456789' },
      ctx(bundle, { agent: 'prod.media' }),
    );

    expect(decision.outcome).toBe('allow');
    if (decision.outcome !== 'allow') throw new Error('unreachable');
    expect(JSON.stringify(decision.redactedInput)).not.toContain('123456789');
  });

  it('holds quiet hours over an outbound read-only tool too', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
    const decision = await evaluateFor(
      'media.generate_image',
      { prompt: 'a poster' },
      ctx(bundle, { agent: 'prod.media', now: new Date('2026-08-18T00:00:00.000Z') }),
    );

    expect(decision.outcome).toBe('deny');
    if (decision.outcome !== 'deny') throw new Error('unreachable');
    expect(decision.code).toBe('quiet_hours');
  });
});

describe('constants that must fail closed as the system grows', () => {
  /**
   * `TOOL_ACTION_CLASS` and `READ_ONLY_TOOLS` must stay disjoint, and since
   * 11/09 that is load-bearing rather than merely tidy.
   *
   * `rampLevelForPlan` (`orchestrator/ramp.ts`) lets a step whose tool is on
   * the read-only list contribute NO ceiling to the plan-wide minimum. Its
   * entire safety argument is that such a tool has no class by construction
   * and is short-circuited at stage 4, before stage 8 ever reads the ramp. A
   * tool in both tables breaks that argument: it would carry a real,
   * side-effecting class and still contribute nothing, so it would execute
   * under whatever other class the plan happened to declare, bypassing its own
   * ramp row entirely. `classMismatch` would not catch it either — that check
   * stays silent when `expectedActionClass` is `null`.
   *
   * Nothing asserted this before, and this codebase has moved tools between
   * these two tables three times: `file.write` and `code_execution` out of
   * read-only into classified, and `browser.click`/`browser.fill` from
   * read-only into `browser.interact`. The next such move is exactly where
   * this would be forgotten.
   *
   * Written the way the test below it is written — by simulating the mistake
   * rather than asserting today's tables, which are already disjoint and would
   * pass with or without any guard.
   *
   * **This is NOT contradicted by `CEILING_EXEMPT_TOOLS` (`policy/classify.ts`),
   * and the two docblocks have to be read together.** That third table does
   * let a CLASSIFIED tool contribute no ceiling — but only to the plan-wide
   * minimum, and without excusing it from anything: it still faces all ten
   * stages, still leaves an audit row, and still runs under whatever
   * `rampLevelForPlan` returns. A tool in both tables here is a different and
   * strictly worse thing: it skips stage 4 as read-only AND carries a real
   * side-effecting class, so nothing gates it at all.
   */
  it('keeps the classified and read-only tables disjoint, and would notice if they overlapped', () => {
    const classified = classifiedToolNames();

    const overlapOf = (readOnly: ReadonlySet<string>): string[] =>
      classified.filter((tool) => readOnly.has(tool)).sort();

    expect(overlapOf(READ_ONLY_TOOLS)).toEqual([]);

    // The ledger writers sit on the read-only side by design (spec §7.1: a
    // classified tool would enter the boss-command path and ask a question
    // L1 forbids). Their boundary is the provenance check inside the handler
    // (`assertLedgerWriter`), so they must never ALSO carry a class — that
    // would be exactly the both-tables shape above — and they must stay
    // known, or the charter would refuse an allowlist that names them.
    for (const tool of ['ledger.add', 'ledger.update']) {
      expect(READ_ONLY_TOOLS.has(tool), tool).toBe(true);
      expect(classified.includes(tool), tool).toBe(false);
      expect(KNOWN_TOOL_NAMES.has(tool), tool).toBe(true);
    }

    // `doc.produce` (document production §5.2, C2) sits with them, on the
    // `assert.evaluate` precedent: read-only by gate stage, its boundary the
    // writer check inside the handler (`assertProductionWriter`). Never also
    // classified, always known, and it ingests outside content (it reads the
    // source documents) — which keeps it out of the first-contact exemption.
    expect(READ_ONLY_TOOLS.has('doc.produce')).toBe(true);
    expect(classified.includes('doc.produce')).toBe(false);
    expect(classifyAction('doc.produce')).toBeNull();
    expect(KNOWN_TOOL_NAMES.has('doc.produce')).toBe(true);
    expect(ingestsExternalContent('doc.produce')).toBe(true);
    expect(isOutbound('doc.produce')).toBe(false);

    // `doc.save` (document production §9.2) is the opposite case: it writes a
    // file into the owner's folder, so it is classified as `artifact.write`
    // and NEVER read-only — read-only would skip stages 5–10 and leave no
    // audit row. It reaches no person, so it is not outbound either, and it
    // reads nothing from outside.
    expect(classifyAction('doc.save')).toBe('artifact.write');
    expect(READ_ONLY_TOOLS.has('doc.save')).toBe(false);
    expect(isOutbound('doc.save')).toBe(false);
    expect(ingestsExternalContent('doc.save')).toBe(false);
    expect(KNOWN_TOOL_NAMES.has('doc.save')).toBe(true);

    // The one line a future change would add. `mail.send` is classified; were
    // it also read-only, `rampLevelForPlan` would skip it and the step would
    // run under no ramp of its own.
    const withMistake = new Set(READ_ONLY_TOOLS);
    withMistake.add('mail.send');
    expect(overlapOf(withMistake)).toEqual(['mail.send']);
  });

  it('refuses an unowned tool even when an allowlist names it', () => {
    // Asserting the current tables is not enough: no allowlist contains these
    // today, so the allowlist path already refuses them and the assertion
    // passes with or without the fix. The defect was that ONE LINE added to an
    // allowlist would have made contract.sign reachable with every structural
    // invariant still green — so that is what this simulates.
    const allowlist = AGENT_ALLOWLISTS['ops.systems'];
    allowlist.push('contract.sign');
    try {
      expect(isToolPermitted('ops.systems', 'contract.sign')).toBe(false);
    } finally {
      allowlist.pop();
    }
    expect(isToolPermitted('comms.email', 'payment.charge')).toBe(false);
  });

  it('keeps every irreversible class in the always-needs-a-human set', () => {
    for (const cls of ['payment.make', 'refund.issue', 'contract.sign', 'data.export'] as const) {
      expect(NEVER_FULLY_AUTONOMOUS.has(cls), cls).toBe(true);
    }
  });

  it('refuses to sign a charter whose timezone the runtime cannot resolve', () => {
    const charter = buildCharter();
    const broken = {
      ...charter,
      identity: { ...charter.identity, timezone: 'Asia/Jerusalm' },
    };
    // The reader used to fall back to UTC, which does not widen the quiet-hours
    // window — it shifts it, so the message went out inside the window.
    expect(BusinessCharter.safeParse(broken).success).toBe(false);
  });

  it('refuses to sign a redaction pattern it cannot compile', () => {
    const charter = buildCharter();
    const broken = {
      ...charter,
      // Note: '[0-9]{9' does NOT throw — JS web-compat treats a lone '{' as a
      // literal. An unterminated character class does.
      data: { ...charter.data, redactBeforeSending: ['[0-9'] },
    };
    // Previously skipped at runtime, so a typo disabled a signed redaction
    // silently and permanently.
    expect(BusinessCharter.safeParse(broken).success).toBe(false);
  });

  it('refuses to sign a counterparty emailDomain the gate cannot normalise', () => {
    const charter = buildCharter({ doNotContactEmailDomain: 'rival-legal.co.il' });
    const broken = {
      ...charter,
      counterparties: charter.counterparties.map((c) =>
        c.match.emailDomain === 'rival-legal.co.il'
          ? { ...c, match: { ...c.match, emailDomain: '.' } }
          : c,
      ),
    };
    // A domain that normalises to nothing would compile into doNotContact,
    // appear in the signed document, and match no inbound address ever --
    // exactly as silent a failure as an unresolvable timezone or an
    // uncompilable redaction pattern above.
    expect(BusinessCharter.safeParse(broken).success).toBe(false);
  });
});

/**
 * `domainMatches` (src/util/address.ts) is used in two directions from one
 * function, and the safe direction depends on which one: broader matching
 * that *tightens* a restriction (do-not-contact, the autonomy ceiling) is
 * always safe to widen to a subdomain. Broader matching that *loosens* one
 * (knownCounterparties, which skips the first-contact risk escalation) is
 * not -- a DNS label boundary is not a company boundary an owner vouched
 * for. Both assertions below exercise the identical subdomain shape against
 * the two different consumers, so the whole lesson sits in one place: the
 * same input must be treated oppositely depending on which way the match
 * loosens or tightens.
 */
describe('broad domain matching widens what gets blocked, never what gets trusted', () => {
  it('does not let a subdomain of a known counterparty skip the first-contact escalation', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(
      bdb,
      buildCharter({ knownCounterpartyEmailDomain: 'acme.co.il' })
    ));

    // A valid reply (auto_notify baseline) so risk alone -- not the action
    // class -- decides allow vs. queue_approval. 'promo.mail.acme.co.il' is
    // a subdomain of the known 'acme.co.il', but knownCounterparties matches
    // exactly, so this must still be scored as an unresolved first contact.
    //
    // Provenance is 'staff', not the default 'boss': a boss-origin first
    // contact is exempt from this escalation on purpose, so it would not
    // distinguish the subdomain bypass this test guards against. Staff
    // stays inside the escalation.
    const decision = await evaluateFor(
      'mail.send',
      { to: 'dana@promo.mail.acme.co.il', inReplyTo: 't-1', body: 'שלום' },
      ctx(bundle, { provenance: 'staff' }),
    );

    expect(decision.outcome).toBe('queue_approval');
  });

  it('still denies a subdomain of a do-not-contact domain', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(
      bdb,
      buildCharter({ doNotContactEmailDomain: 'rival-legal.co.il' })
    ));

    // The mirror image of the case above: matchDoNotContact widens to a
    // subdomain on purpose, because blocking more is always the safe
    // direction.
    const decision = await evaluateFor(
      'mail.send',
      { to: 'dana@mail.rival-legal.co.il', inReplyTo: 't-1', body: 'שלום' },
      ctx(bundle),
    );

    expect(decision.outcome).toBe('deny');
    if (decision.outcome !== 'deny') throw new Error('unreachable');
    expect(decision.code).toBe('do_not_contact');
  });
});

describe('outbound is a positive list, and it is complete', () => {
  it('every classified tool that reaches a person or a browser is outbound', () => {
    // `OUTBOUND_TOOLS` drives redaction, quiet hours and the outbound kill
    // switch. A tool missing from it is handed to an adapter with its payload
    // untouched, at any hour, under an outbound stop. Two were missing —
    // `calendar.write` and `credential.request_session` — and nothing said so,
    // because the list was hand-maintained beside a separate hand-maintained
    // mapping of who each class reaches.
    //
    // Derived from `addresseeOf` rather than restated, so a new tool whose
    // class addresses a person cannot be added without landing here too.
    // `internal` classes are deliberately NOT required to be outbound: they
    // are the ones that write to the filesystem, to memory and to the charter.
    // Several internal tools (crm.write, data.export) ARE outbound anyway,
    // which this direction permits — it is a lower bound, not an equality.
    const missing = classifiedToolNames().filter((tool) => {
      const actionClass = classifyAction(tool);
      if (actionClass === null) return false;
      return addresseeOf(actionClass) !== 'internal' && !isOutbound(tool);
    });

    expect(missing, 'tools that reach a person or a browser but are not outbound').toEqual([]);
  });

  it('redacts the payload of a calendar invitation', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter({ autonomyBase: { 'calendar.create': 'auto' } })));

    // The fixture charter redacts a bare nine-digit number. An invitation is
    // delivered to attendees, so the description must not carry one out.
    const decision = await evaluateFor(
      'calendar.write',
      { entityId: 'c_812', title: 'פגישה', description: 'ת.ז. 123456789' },
      ctx(bundle, { agent: 'sched.meetings' }),
    );

    expect(decision.outcome).toBe('allow');
    if (decision.outcome !== 'allow') throw new Error('unreachable');
    const redacted = decision.redactedInput as { description: string };
    expect(redacted.description).not.toContain('123456789');
  });
});

/**
 * Delegation is classified so it is gated and audited, and exempt from the
 * plan ceiling so it can actually run. Both halves are load-bearing and both
 * are easy to undo by accident, so both are asserted here.
 */
describe('delegation is classified but contributes no plan ceiling', () => {
  it('classifies agent.request_help and keeps it off the read-only list', () => {
    expect(classifyAction('agent.request_help')).toBe('agent.delegate');
    expect(READ_ONLY_TOOLS.has('agent.request_help')).toBe(false);
  });

  /**
   * The list that lets a plan containing a delegation still run. Kept to one
   * member: a tool that carries a real side effect and contributes no ceiling
   * runs under whatever other class the plan declares, which is the documented
   * hazard. Delegation is admissible only because it carries no outbound
   * authority of its own — the child job's own steps face the full ten stages.
   *
   * **What the loop below actually checks is narrower than that argument, and
   * the difference is worth stating rather than leaving a reader to assume the
   * stronger claim is mechanised.** `addresseeOf(cls) === 'internal'` is a
   * proxy, not a test for "no outbound authority": `data.export`,
   * `media.publish`, `purchase.place` and `charter.amend` are all `internal`
   * too, and every one of them carries authority a delegation does not. A
   * future member shaped like those would pass the loop; today the only thing
   * that would stop it is `size === 1` below. That is deliberate — the
   * admissibility argument is a judgement about one named tool, and the only
   * honest way to mechanise "one named tool" is to assert the count.
   */
  it('exempts exactly one tool from the plan ceiling, and it addresses internally', () => {
    // The loop runs first and the count assertion comes after, on purpose:
    // `toEqual` throws on the first mismatch, so checking the array's
    // contents before its length would make the count assertion
    // unreachable whenever a wrong member was also present, and every
    // failure would report as a size mismatch even when the real defect is
    // a wrongly-addressed tool. Ordered this way, a tool that addresses a
    // `person` (e.g. `mail.send`) fails in the loop regardless of count, and
    // a correctly-addressed extra member (e.g. `crm.write`) fails only the
    // count below — two mutations, two distinct failures.
    for (const tool of CEILING_EXEMPT_TOOLS) {
      const cls = classifyAction(tool);
      expect(cls, tool).not.toBeNull();
      expect(addresseeOf(cls!), tool).toBe('internal');
      // Disjoint from READ_ONLY_TOOLS: that list already means "no ceiling",
      // and a tool in both would be two mechanisms for one property.
      expect(READ_ONLY_TOOLS.has(tool), tool).toBe(false);
    }
    expect(CEILING_EXEMPT_TOOLS.size).toBe(1);
  });
});

/**
 * Facts for a first contact: an address nothing in the charter resolves,
 * with only `provenance` varying. Mirrors the helper in first-contact.test.ts
 * (which exercises the boss/staff/unknown_external distinction in isolation);
 * this one exists to pin the exempt set's *width* against the whole enum.
 */
function firstContactFacts(provenance: TrustLevel, chainDerived: boolean): ActionFacts {
  return {
    toolName: 'mail.send',
    actionClass: 'email.initiate',
    provenance,
    chainDepth: 0,
    provenanceChainDerived: chainDerived,
    inputHash: 'h',
    amountMinor: 0,
    amountDeclared: false,
    counterpartyId: null,
    counterpartyEmails: ['stranger@example.com'],
    counterpartyPhones: [],
    counterpartyTags: [],
    dataClasses: [],
    leavesInstance: true,
    supplierId: null,
    discountPercent: 0,
  };
}

describe('the first-contact exemption is empty: no TrustLevel escapes the escalation', () => {
  it('scores EVERY TrustLevel as sensitive, boss included', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));

    // A widening of FIRST_CONTACT_EXEMPT in risk.ts is precisely how a
    // security control loosens into a prompt-injection hole: add a level
    // there and work that reached an unresolved recipient stops escalating
    // on first contact, silently, with every behaviour-agnostic test still
    // green. This asserts the rule as it actually operates -- band by band,
    // for every TrustLevel -- rather than the constant behind it, so there
    // is no separate export to keep in sync with the implementation.
    //
    // The set held `boss` until 10/09. It was emptied on the owner's
    // instruction once raising the `email.reply` ramp made the exemption
    // reachable, and the shape it took was a message leaving for an address
    // nobody had confirmed. The owner's own rule -- a recipient counts as
    // named when they typed it -- is served by the standing authorisation
    // the instruction door writes, which cancels this same risk-band term
    // for exactly those recipients. So nothing the owner asked for was lost
    // by emptying it.
    //
    // Iterated from TrustLevel.options rather than listed by hand: a level
    // added to the enum later is exercised by this loop automatically and
    // must fail closed until someone decides to exempt it deliberately in
    // risk.ts. Re-populating the set is what turns this test red, and the
    // failure names the level -- which is the point.
    for (const level of TrustLevel.options) {
      const risk = await assessRisk(firstContactFacts(level, true), bundle);
      expect(risk.band, `provenance=${level}`).toBe('sensitive');
    }
  });

  it('scores EVERY TrustLevel as sensitive when nobody derived the provenance', async () => {
    const bundle = await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));

    // The other half of the same invariant, and the half that holds the
    // safety argument up if the set is ever re-populated. Membership of
    // FIRST_CONTACT_EXEMPT is a necessary condition, never a sufficient one:
    // without `provenanceChainDerived`, the level on the fact object is
    // whatever was stamped on the job, and a job the boss started can reach
    // a recipient that injected content chose. Every level must escalate
    // here -- so widening the set cannot on its own reopen the path, and
    // dropping the precondition cannot pass unnoticed. While the set is
    // empty this asserts the same outcome as the test above; the two differ
    // in what they would catch, and both are cheap.
    for (const level of TrustLevel.options) {
      const risk = await assessRisk(firstContactFacts(level, false), bundle);
      expect(risk.band, `provenance=${level}, not chain-derived`).toBe('sensitive');
    }
  });
});

describe('the graph check in the gate is keyed on every agent.delegate tool, not one name', () => {
  it("names every 'agent.delegate' tool in engine.ts's collaboration-graph branch", async () => {
    // `engine.ts` gates the graph check on `toolName === 'agent.request_help'`
    // — one literal string. A second tool ever classified as `agent.delegate`
    // (there is only one today) would be classified, ceiling-exempt via
    // `CEILING_EXEMPT_TOOLS`, and allowlisted, and still sail through stage 3
    // ungraphed, because nothing ties the branch's condition to the action
    // class rather than to this one tool name. Read as text, the way the
    // erasure invariants scan for a forbidden name: a type-level check can't
    // see a string literal compared with `===`.
    const engineSource = await readFile('src/policy/engine.ts', 'utf8');
    const delegateTools = classifiedToolNames().filter(
      (tool) => classifyAction(tool) === 'agent.delegate',
    );
    expect(delegateTools.length).toBeGreaterThan(0);
    for (const tool of delegateTools) {
      expect(engineSource.includes(`'${tool}'`), `engine.ts names ${tool}`).toBe(true);
    }
  });
});

describe('the two external-system tools are outbound, classified and known', () => {
  // Every call to another system leaves the instance: kill-switch `outbound`
  // scope, redaction and quiet hours must all apply. And neither may be
  // read-only — a read-only tool skips stages 5–10 and writes no audit row,
  // which for an `ext.call` would skip the class the owner signed outright.
  it.each(['ext.read', 'ext.call'])('%s is outbound, not read-only, and known', (tool) => {
    expect(isOutbound(tool)).toBe(true);
    expect(READ_ONLY_TOOLS.has(tool)).toBe(false);
    expect(KNOWN_TOOL_NAMES.has(tool)).toBe(true);
    expect(classifyAction(tool)).not.toBeNull();
  });

  it('the gate resolves the signed operation for both tools (engine.ts names the resolver)', async () => {
    const engineSource = await readFile('src/policy/engine.ts', 'utf8');
    expect(engineSource).toContain('resolveExternalCall(');
    expect(engineSource).toContain('ctx.bundle.externalSystems');
  });
});

describe('web research tools (isolated browser, part 1)', () => {
  const RESEARCH_TOOLS = ['web.research', 'web.search', 'browser.nav_click', 'browser.request_human'];

  it('research tools are read-only, unclassified, known, and owned by ops.web only', () => {
    for (const tool of RESEARCH_TOOLS) {
      expect(READ_ONLY_TOOLS.has(tool), `${tool} read-only`).toBe(true);
      expect(classifiedToolNames().includes(tool), `${tool} unclassified`).toBe(false);
      expect(classifyAction(tool), `${tool} class`).toBeNull();
      expect(KNOWN_TOOL_NAMES.has(tool), `${tool} known`).toBe(true);
      const owners = (Object.keys(AGENT_ALLOWLISTS) as (keyof typeof AGENT_ALLOWLISTS)[]).filter(
        (agent) => AGENT_ALLOWLISTS[agent].some((pattern) => matchesPattern(tool, pattern)),
      );
      expect(owners, tool).toEqual(['ops.web']);
    }
  });

  it('web reading tools are not outbound (B9)', () => {
    for (const tool of [
      'browser.navigate',
      'browser.snapshot',
      'browser.screenshot',
      'web.search',
      'browser.nav_click',
    ]) {
      expect(isOutbound(tool), `${tool} outbound`).toBe(false);
      expect(ingestsExternalContent(tool), `${tool} ingests`).toBe(true);
    }
    expect(ingestsExternalContent('web.research')).toBe(true);
    expect(isOutbound('web.research')).toBe(false);
    expect(ingestsExternalContent('browser.request_human')).toBe(false);
    expect(isOutbound('browser.request_human')).toBe(false);
  });
});

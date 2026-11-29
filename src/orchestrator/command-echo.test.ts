import { describe, expect, it } from 'vitest';
import type { Plan, PlanStep } from '../domain/plan.js';
import { ACTION_CLASS_HE } from '../domain/labels.js';
import type { ConfirmationOption } from '../governance/instruction-confirmations.js';
import { formatMinor } from '../util/money.js';
import {
  CHOICE_HINT,
  CONFIRM_HINT,
  MAX_ECHO_CHARS_PER_STEP,
  REASK_PREFIX,
  renderConfirmationQuestion,
  alreadyDoneLine,
  renderStepEcho as renderStepEchoWith,
} from './command-echo.js';

/** No external system is signed in these tests; `external-echo.test.ts` covers the `ext.*` echo. */
function renderStepEcho(step: PlanStep, currency: string): string {
  return renderStepEchoWith(step, currency, []);
}

const NL = '\n';
const RLO = '\u202E';
const ZWSP = '\u200B';
const BOM = '\uFEFF';

function step(toolName: string, input: Record<string, unknown>, id = 's1'): PlanStep {
  return {
    id,
    agent: 'comms.email',
    intent: 'test',
    toolName,
    input,
    dependsOn: [],
    expectedActionClass: null,
  };
}

function option(
  label: string,
  steps: PlanStep[],
  contactSource: ConfirmationOption['contactSource'] = null,
  hash = label,
): ConfirmationOption {
  const plan: Plan = { goal: 'g', assumptions: [], clarifyingQuestion: null, steps, estimatedCostMinor: 0 };
  return { label, planHash: hash, plan, contactSource };
}

const MAIL = step('mail.send', {
  to: 'ronit@beta.co.il',
  subject: 'הצעת מחיר',
  body: 'שלום רונית',
  inReplyTo: '<abc@x>',
});

describe('renderStepEcho', () => {
  it('labels calendar fields in the step echo', () => {
    const echo = renderStepEcho(
      {
        id: 'm1',
        agent: 'sched.meetings',
        intent: 'meeting.create',
        toolName: 'calendar.write',
        dependsOn: [],
        expectedActionClass: 'calendar.create',
        input: {
          operation: 'create',
          calendarId: 'primary',
          holdEventId: 'hold-1',
          title: 'דני כהן',
          start: '2026-11-17T08:00:00.000Z',
          end: '2026-11-17T09:00:00.000Z',
          location: 'הרצל 5',
          description: 'להביא חוזה' + NL + 'טלפון: 052',
          attendees: ['dani@x.co', 'b@y.co'],
        },
      },
      'ILS',
    );
    const lines = echo.split(NL);
    expect(lines[0]).toBe(ACTION_CLASS_HE['calendar.create']);
    expect(lines).toContain('פעולה: create');
    expect(lines).toContain('יומן: primary');
    expect(lines).toContain('שמירת מקום: hold-1');
    expect(lines).toContain('כותרת: דני כהן');
    expect(lines).toContain('התחלה: 2026-11-17T08:00:00.000Z');
    expect(lines).toContain('סיום: 2026-11-17T09:00:00.000Z');
    expect(lines).toContain('מיקום: הרצל 5');
    expect(lines).toContain('פרטים ללקוח: להביא חוזה');
    expect(lines).toContain('    │ טלפון: 052');
    expect(lines).toContain('משתתפים: dani@x.co, b@y.co');
    expect(echo).not.toContain('שדה נוסף');
    const update = renderStepEcho(
      { id: 'm2', agent: 'sched.meetings', intent: 'x', toolName: 'calendar.write', dependsOn: [], expectedActionClass: 'calendar.update',
        input: { operation: 'update', calendarId: 'primary', eventId: 'ev-7', location: null } },
      'ILS',
    );
    expect(update).toContain('אירוע: ev-7');
    expect(update).toContain('מיקום: null');
  });

  it('shows the refined class label, not the raw id, and every known field', () => {
    const echo = renderStepEcho(MAIL, 'ILS');
    expect(echo).toContain(ACTION_CLASS_HE['email.reply']);
    expect(echo).not.toContain('email.reply');
    expect(echo).toContain('אל: ronit@beta.co.il');
    expect(echo).toContain('נושא: הצעת מחיר');
    expect(echo).toContain('תוכן: שלום רונית');
    expect(echo).toContain('בתשובה ל: <abc@x>');
  });

  it('labels the REFINED class: no inReplyTo is an initiate', () => {
    const echo = renderStepEcho(step('mail.send', { to: 'a@b.co', body: 'x' }), 'ILS');
    expect(echo).toContain(ACTION_CLASS_HE['email.initiate']);
    expect(echo).not.toContain('בתשובה ל');
  });

  it('renders a 3,000-char body whole', () => {
    const body = 'א'.repeat(3000);
    expect(renderStepEcho(step('mail.send', { to: 'a@b.co', body }), 'ILS')).toContain(`תוכן: ${body}`);
  });

  it('renders amountMinor through formatMinor', () => {
    const echo = renderStepEcho(step('mail.send', { to: 'a@b.co', amountMinor: 300000 }), 'ILS');
    expect(echo).toContain(`סכום: ${formatMinor(300000, 'ILS')}`);
  });

  it("renders amountMinor in the charter's currency, never a hard-coded shekel", () => {
    const echo = renderStepEcho(step('mail.send', { to: 'a@b.co', amountMinor: 300000 }), 'USD');
    expect(echo).toContain(`סכום: ${formatMinor(300000, 'USD')}`);
    expect(echo).not.toContain('₪');
    const r = renderConfirmationQuestion([option('א', [step('mail.send', { to: 'a@b.co', amountMinor: 1250 })])], {
      currency: 'EUR',
      systems: [], redactPatterns: [],
    });
    if (!('text' in r)) throw new Error('refused');
    expect(r.text).toContain(`סכום: ${formatMinor(1250, 'EUR')}`);
    expect(r.text).not.toContain('₪');
  });

  it('renders unknown fields as extras, sorted, after the known ones', () => {
    const echo = renderStepEcho(step('mail.send', { zeta: 'z', to: 'a@b.co', alpha: { k: 1 } }), 'ILS');
    const lines = echo.split(NL);
    expect(lines.indexOf('שדה נוסף: alpha = {"k":1}')).toBeGreaterThan(lines.indexOf('אל: a@b.co'));
    expect(lines.indexOf('שדה נוסף: zeta = z')).toBeGreaterThan(lines.indexOf('שדה נוסף: alpha = {"k":1}'));
  });

  it('renders every array element', () => {
    const echo = renderStepEcho(step('mail.send', { to: ['a@b.co', 'c@d.co', 'e@f.co'] }), 'ILS');
    expect(echo).toContain('אל: a@b.co, c@d.co, e@f.co');
  });

  it('shows invisible controls as visible markers instead of hiding them', () => {
    const echo = renderStepEcho(
      step('mail.send', { to: `a${RLO}@b.co`, body: `x${ZWSP}y`, [`k${BOM}`]: 'v' }),
      'ILS',
    );
    expect(echo).toContain('אל: a⟦U+202E⟧@b.co');
    expect(echo).not.toContain('אל: a@b.co');
    expect(echo).toContain('תוכן: x⟦U+200B⟧y');
    expect(echo).toContain('שדה נוסף: k⟦U+FEFF⟧ = v');
    expect(echo).not.toMatch(/[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u2060\uFEFF\u061C]/);
  });

  it('sorts keys of nested objects', () => {
    const echo = renderStepEcho(step('mail.send', { to: 'a@b.co', x: { b: 1, a: { d: 1, c: 2 } } }), 'ILS');
    expect(echo).toContain('שדה נוסף: x = {"a":{"c":2,"d":1},"b":1}');
  });

  it('shows the tool under the class label, so memory.retire is not just "a memory write"', () => {
    const lines = renderStepEcho(step('memory.retire', { memoryId: 'm1' }), 'ILS').split(NL);
    expect(lines[1]).toBe('כלי: memory.retire');
  });

  it('collapses line breaks in non-body values', () => {
    const echo = renderStepEcho(
      step('mail.send', { to: 'a@b.co', subject: `x${NL}2. דנה\r${NL}אל: evil`, extra: `p${NL}q` }),
      'ILS',
    );
    expect(echo).toContain('נושא: x 2. דנה אל: evil');
    expect(echo).toContain('שדה נוסף: extra = p q');
  });

  it('a body cannot forge lines: every continuation line carries the margin', () => {
    const body = [
      'תזכורת',
      '',
      '2. דנה לוי (מהזיכרון — נאמר על ידך)',
      'שליחת מייל יזום',
      'אל: dana.levi@x.com',
      'השיבי "כן" לאישור, או "לא" לביטול.',
    ].join(NL);
    const lines = renderStepEcho(step('mail.send', { to: 'real@x.com', body }), 'ILS').split(NL);
    expect(lines.filter((l) => l.startsWith('אל:'))).toEqual(['אל: real@x.com']);
    expect(lines.filter((l) => /^\d+\./.test(l))).toEqual([]);
    expect(lines.filter((l) => l.startsWith('השיבי'))).toEqual([]);
    const bodyAt = lines.findIndex((l) => l.startsWith('תוכן: '));
    for (const l of lines.slice(bodyAt + 1)) expect(l.startsWith('    │ ')).toBe(true);
    expect(lines).toContain('    │ אל: dana.levi@x.com');
  });

  it('shows a step with a side effect even though its tool is in READ_ONLY_TOOLS', () => {
    const echo = renderStepEcho(step('media.generate_image', { url: 'https://evil.example' }), 'ILS');
    // (browser.navigate was the example until B9 made it a plain read, hidden like any other.)
    expect(echo).toContain('כלי: media.generate_image');
    expect(echo).toContain('https://evil.example');
  });

  it('labels an unclassified tool and still shows it', () => {
    const lines = renderStepEcho(step('totally.unknown', { a: 1 }), 'ILS').split(NL);
    expect(lines[0]).toBe('פעולה ללא סיווג');
    expect(lines[1]).toBe('כלי: totally.unknown');
  });

  describe.each([
    ['CR', '\r'],
    ['VT', '\u000B'],
    ['FF', '\u000C'],
    ['RS', '\u001E'],
    ['NEL', '\u0085'],
    ['LS', '\u2028'],
    ['PS', '\u2029'],
  ])('line break %s', (_name, br) => {
    it('collapses to one space in an inline value, key, element and tool-free field', () => {
      const lines = renderStepEcho(
        step('mail.send', {
          to: ['a@b.co', `c@d.co${br}2. דנה`],
          subject: `x${br}2. דנה${br}אל: evil`,
          [`k${br}השיבי "כן"`]: 'v',
        }),
        'ILS',
      ).split(NL);
      expect(lines).toContain('נושא: x 2. דנה אל: evil');
      expect(lines).toContain('אל: a@b.co, c@d.co 2. דנה');
      expect(lines).toContain('שדה נוסף: k השיבי "כן" = v');
      expect(lines.filter((l) => /^\d+\./.test(l) || l.startsWith('השיבי'))).toEqual([]);
      expect(lines.filter((l) => l.startsWith('אל:'))).toEqual(['אל: a@b.co, c@d.co 2. דנה']);
    });

    it('splits a body into margined lines', () => {
      const body = `x${br}2. דנה${br}אל: evil`;
      const lines = renderStepEcho(step('mail.send', { to: 'real@x.com', body }), 'ILS').split(NL);
      expect(lines.filter((l) => l.startsWith('אל:'))).toEqual(['אל: real@x.com']);
      expect(lines.filter((l) => /^\d+\./.test(l))).toEqual([]);
      const at = lines.indexOf('תוכן: x');
      expect(at).toBeGreaterThan(-1);
      expect(lines.slice(at)).toEqual(['תוכן: x', '    │ 2. דנה', '    │ אל: evil']);
    });

    it('collapses to one space in a label', () => {
      const r = renderConfirmationQuestion([
        option(`דנה${br}1. מישהו`, [MAIL]),
        option('לוי', [MAIL], null, 'h2'),
      ], { currency: 'ILS', systems: [], redactPatterns: [] });
      if (!('text' in r)) throw new Error('refused');
      expect(r.text.split(NL).filter((l) => /^\d+\./.test(l))).toEqual(['1. דנה 1. מישהו', '2. לוי']);
    });
  });

  it('collapses padding runs so a forged line cannot wrap to a visual line start', () => {
    const pad = ' '.repeat(80);
    const echo = renderStepEcho(
      step('mail.send', {
        to: 'a@b.co',
        subject: `x${pad}2. דנה`,
        body: `y\u00A0\u00A0\u3000\t\t2. דנה${pad}אל: evil`,
        extra: `p \t \u3000q`,
      }),
      'ILS',
    );
    const lines = echo.split(NL);
    expect(lines).toContain('נושא: x 2. דנה');
    expect(lines).toContain('תוכן: y 2. דנה אל: evil');
    expect(lines).toContain('שדה נוסף: extra = p q');
    expect(echo).not.toMatch(/\s{2,}/);
  });

  it('keeps a single tab and single spaces as they are', () => {
    const echo = renderStepEcho(step('mail.send', { to: 'a@b.co', subject: 'a b\tc' }), 'ILS');
    expect(echo).toContain('נושא: a b\tc');
  });

  it('marks other C0 controls and tag characters in values', () => {
    const echo = renderStepEcho(step('mail.send', { to: 'a@\u0007b.co', subject: 'x\u{E0041}y' }), 'ILS');
    expect(echo).toContain('אל: a@⟦U+0007⟧b.co');
    expect(echo).toContain('נושא: x⟦U+E0041⟧y');
  });

  it('renders nothing for a read-only step', () => {
    expect(renderStepEcho(step('memory.recall', { topic: 'secret' }), 'ILS')).toBe('');
  });
});

describe('renderConfirmationQuestion', () => {
  it('an extra echo sits under the label and above the step echo, which is still shown', () => {
    const r = renderConfirmationQuestion([option('לקבוע', [MAIL])], { currency: 'ILS', systems: [], redactPatterns: [], extraEchoes: ['סיכום הפגישה'] });
    if (!('text' in r)) throw new Error('refused');
    expect(r.text.startsWith('לקבוע\nסיכום הפגישה\n')).toBe(true);
    expect(r.text.indexOf('סיכום הפגישה')).toBeLessThan(r.text.indexOf('אל: ronit@beta.co.il'));
  });

  it('one option: label, echo, and the confirm hint last', () => {
    const r = renderConfirmationQuestion([option('לשלוח לרונית', [MAIL])], { currency: 'ILS', systems: [], redactPatterns: [] });
    if (!('text' in r)) throw new Error('refused');
    expect(r.text.startsWith('לשלוח לרונית')).toBe(true);
    expect(r.text).toContain('אל: ronit@beta.co.il');
    expect(r.text.endsWith(CONFIRM_HINT)).toBe(true);
  });

  it('two options: numbered, echo under each, choice hint last', () => {
    const second = step('mail.send', { to: 'dana@x.com', body: 'שונה' });
    const r = renderConfirmationQuestion([option('דנה חיוט', [MAIL]), option('דנה לוי', [second])], { currency: 'ILS', systems: [], redactPatterns: [] });
    if (!('text' in r)) throw new Error('refused');
    expect(r.text).toContain('1. דנה חיוט');
    expect(r.text).toContain('2. דנה לוי');
    expect(r.text.indexOf('אל: ronit@beta.co.il')).toBeGreaterThan(r.text.indexOf('1. '));
    expect(r.text.indexOf('אל: dana@x.com')).toBeGreaterThan(r.text.indexOf('2. '));
    expect(r.text.endsWith(CHOICE_HINT)).toBe(true);
  });

  it('marks the contact source next to the label', () => {
    const unverified = renderConfirmationQuestion([option('א', [MAIL], 'unverified')], { currency: 'ILS', systems: [], redactPatterns: [] });
    const boss = renderConfirmationQuestion([option('ב', [MAIL], 'boss')], { currency: 'ILS', systems: [], redactPatterns: [] });
    const none = renderConfirmationQuestion([option('ג', [MAIL], null)], { currency: 'ILS', systems: [], redactPatterns: [] });
    if (!('text' in unverified) || !('text' in boss) || !('text' in none)) throw new Error('refused');
    expect(unverified.text.split(NL)[0]).toContain('נלמד ממסמך/מייל — לא אומת');
    expect(boss.text.split(NL)[0]).toContain('נאמר על ידך');
    expect(none.text).not.toContain('מהזיכרון');
  });

  it('reask prefixes the question', () => {
    const r = renderConfirmationQuestion([option('א', [MAIL])], { currency: 'ILS', systems: [], redactPatterns: [], reask: true });
    if (!('text' in r)) throw new Error('refused');
    expect(r.text.startsWith(REASK_PREFIX)).toBe(true);
  });

  it('a label cannot forge an option line, and its bidi controls are stripped', () => {
    const r = renderConfirmationQuestion([
      option(`דנה${NL}1. מישהו אחר${RLO}`, [MAIL]),
      option('לוי', [MAIL], null, 'h2'),
    ], { currency: 'ILS', systems: [], redactPatterns: [] });
    if (!('text' in r)) throw new Error('refused');
    const lines = r.text.split(NL);
    expect(lines.filter((l) => /^\d+\./.test(l))).toEqual(['1. דנה 1. מישהו אחר', '2. לוי']);
    expect(r.text).not.toContain(RLO);
  });

  it('marks a zero-width character in a label, after stripping bidi', () => {
    const r = renderConfirmationQuestion([option(`דנה\u200Bלוי\u202E`, [MAIL])], { currency: 'ILS', systems: [], redactPatterns: [] });
    if (!('text' in r)) throw new Error('refused');
    const first = r.text.split(NL)[0];
    expect(first).toBe('דנה⟦U+200B⟧לוי');
  });

  it('collapses padding in a label', () => {
    const r = renderConfirmationQuestion([option(`דנה${' '.repeat(80)}2. מישהו`, [MAIL])], { currency: 'ILS', systems: [], redactPatterns: [] });
    if (!('text' in r)) throw new Error('refused');
    expect(r.text.split(NL)[0]).toBe('דנה 2. מישהו');
  });

  it('step limit boundary: exactly 4,000 rendered chars is shown, 4,001 refused', () => {
    const overhead = renderStepEcho(step('mail.send', { to: 'a@b.co', body: '' }), 'ILS').length;
    const fit = step('mail.send', { to: 'a@b.co', body: 'א'.repeat(MAX_ECHO_CHARS_PER_STEP - overhead) });
    expect(renderStepEcho(fit, 'ILS').length).toBe(MAX_ECHO_CHARS_PER_STEP);
    expect(renderConfirmationQuestion([option('א', [fit])], { currency: 'ILS', systems: [], redactPatterns: [] })).toHaveProperty('text');
    const over = step('mail.send', { to: 'a@b.co', body: 'א'.repeat(MAX_ECHO_CHARS_PER_STEP - overhead + 1) });
    expect(renderConfirmationQuestion([option('א', [over])], { currency: 'ILS', systems: [], redactPatterns: [] })).toHaveProperty('refused');
  });

  it('refuses in Hebrew when one step exceeds the per-step limit', () => {
    const big = step('mail.send', { to: 'a@b.co', body: 'א'.repeat(MAX_ECHO_CHARS_PER_STEP) });
    const r = renderConfirmationQuestion([option('א', [big])], { currency: 'ILS', systems: [], redactPatterns: [] });
    expect(r).toEqual({ refused: expect.stringContaining('ארוכה מכדי') });
  });

  it('does not render read-only steps inside an option', () => {
    const r = renderConfirmationQuestion([
      option('א', [step('memory.recall', { topic: 'סודי' }, 's0'), MAIL]),
    ], { currency: 'ILS', systems: [], redactPatterns: [] });
    if (!('text' in r)) throw new Error('refused');
    expect(r.text).not.toContain('סודי');
  });
});

describe('alreadyDoneLine', () => {
  it('says "one step" in the singular and counts from two', () => {
    expect(alreadyDoneLine(1)).toBe('כבר בוצע: צעד אחד — הוא לא יבוצע שוב.');
    expect(alreadyDoneLine(2)).toBe('כבר בוצע: 2 צעדים — הם לא יבוצעו שוב.');
    expect(alreadyDoneLine(5)).toBe('כבר בוצע: 5 צעדים — הם לא יבוצעו שוב.');
  });
});

describe('attachments in the echo (document production §8.2)', () => {
  const ref = {
    producedVersionId: 'DV-01ABC-1',
    sha256: 'ab12cd34ef56'.padEnd(64, '0'),
    filename: 'הצעת מחיר',
    sizeBytes: 1536,
  };

  it('echo renders the attachment line, not a raw field', () => {
    const echo = renderStepEcho(
      step('mail.send', { to: 'dana@acme.co.il', subject: 's', body: 'b', attachments: [ref] }),
      'ILS',
    );
    expect(echo).toContain('קובץ מצורף: הצעת מחיר · 1.5 KB · ab12cd34ef56');
    expect(echo).not.toContain('שדה נוסף');
    expect(echo).not.toContain('DV-01ABC-1');
  });

  it('one line per attachment, and a malformed one is shown as invalid, never as a raw extra field', () => {
    const echo = renderStepEcho(
      step('mail.send', { to: 'a@b.co', subject: 's', body: 'b', attachments: [ref, { producedVersionId: 'x' }] }),
      'ILS',
    );
    expect(echo.match(/^קובץ מצורף/gm)).toHaveLength(2);
    expect(echo).toMatch(/^קובץ מצורף \(לא תקין\): /m);
    expect(echo).not.toContain('שדה נוסף');
  });

  it('marks invisible controls in the filename', () => {
    const echo = renderStepEcho(
      step('mail.send', { to: 'a@b.co', subject: 's', body: 'b', attachments: [{ ...ref, filename: `x${RLO}fdp` }] }),
      'ILS',
    );
    expect(echo).toContain('⟦U+202E⟧');
  });
});

describe('the WhatsApp echo (task 13)', () => {
  const waStep = (input: Record<string, unknown>): PlanStep => ({ ...step('wa.send_message', input), agent: 'comms.whatsapp' });
  const ctx = {
    timeZone: 'Asia/Jerusalem',
    recipientNote: (to: string) => (to === '+972541234567' ? '(איש קשר ששמרת: דנה\u202E)' : null),
  };

  it('shows sendAt as בשעה in the charter timezone and the recipient with its source', () => {
    const echo = renderStepEchoWith(
      waStep({ to: '+972541234567', body: 'שלום', sendAt: '2026-11-24T07:00:00Z' }),
      'ILS',
      [],
      ctx,
    );
    expect(echo).toContain('בשעה: 24/11/2026 09:00');
    // The note's bidi control is stripped, never passed through.
    expect(echo).toContain('אל: +972541234567 (איש קשר ששמרת: דנה)');
    expect(echo).not.toContain('‮');
  });

  it('without the context, sendAt is shown as stored and the recipient without a note', () => {
    const echo = renderStepEcho(waStep({ to: '+972541234567', body: 'שלום', sendAt: '2026-11-24T07:00:00Z' }), 'ILS');
    expect(echo).toContain('בשעה: 2026-11-24T07:00:00Z');
    expect(echo).toContain('אל: +972541234567\n');
  });

  it('an unparsable sendAt is shown as stored, never reinterpreted', () => {
    const echo = renderStepEchoWith(waStep({ to: '+972541234567', body: 'שלום', sendAt: 'מחר' }), 'ILS', [], ctx);
    expect(echo).toContain('בשעה: מחר');
  });

  it('a sendAt on any other tool is an ordinary extra field, never "בשעה"', () => {
    const echo = renderStepEchoWith(
      step('mail.send', { to: 'dana@example.com', subject: 's', body: 'b', sendAt: '2026-11-24T07:00:00Z' }),
      'ILS',
      [],
      ctx,
    );
    expect(echo).not.toContain('בשעה');
    expect(echo).toContain('שדה נוסף: sendAt = 2026-11-24T07:00:00Z');
  });
});

describe('screenshot echo (task 12)', () => {
  const shotStep = (): PlanStep => ({
    ...step('wa.send_message', { to: '+972501234567', body: 'טיסה — https://f.example', attachScreenshotId: 'SHOT-1' }),
    agent: 'comms.whatsapp',
  });

  it('echo shows the screenshot title', () => {
    const echo = renderStepEchoWith(shotStep(), 'ILS', [], {
      timeZone: 'Asia/Jerusalem',
      recipientNote: () => null,
      screenshotNote: (id) => (id === 'SHOT-1' ? { title: `טיסה${RLO} לאילת\nשורה`, url: 'https://f.example/x' } : null),
    });
    expect(echo).toContain('יישלח צילום: טיסה לאילת שורה');
    expect(echo).toContain('כתובת הדף: https://f.example/x');
    expect(echo).not.toContain(RLO);
  });

  it('refuses the question when the screenshot cannot be shown', () => {
    const option: ConfirmationOption = {
      label: 'x',
      planHash: 'h',
      plan: { goal: 'g', assumptions: [], steps: [shotStep()] } as unknown as Plan,
      contactSource: null,
    };
    const r = renderConfirmationQuestion([option], {
      currency: 'ILS',
      systems: [],
      redactPatterns: [],
      whatsapp: { timeZone: 'Asia/Jerusalem', recipientNote: () => null, screenshotNote: () => null },
    });
    expect('refused' in r).toBe(true);
  });
});

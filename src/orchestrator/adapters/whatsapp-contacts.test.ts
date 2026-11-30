import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { webShotDir } from '../../tenancy/paths.js';
import { createFakeGateway } from '../../whatsapp/fake-gateway.js';
import type { WhatsAppGateway } from '../../whatsapp/gateway.js';
import { createWhatsAppContactsAdapter } from './whatsapp-contacts.js';
import type { AdapterCall } from './types.js';

function call(input: unknown, extra: Partial<AdapterCall> = {}): AdapterCall {
  return {
    toolName: 'wa.send_message',
    input,
    credential: null,
    endpoint: null,
    businessId: 'biz-1',
    idempotencyKey: 'idem-1',
    attachments: [],
    signal: new AbortController().signal,
    ...extra,
  };
}

type ShotLookup = (businessId: string, shotId: string) => Promise<{ path: string; sha256: string } | null>;

function setup(opts: { number?: string | null; gateway?: WhatsAppGateway; screenshotFile?: ShotLookup } = {}) {
  const gateway = opts.gateway ?? createFakeGateway();
  const recorded: unknown[] = [];
  const adapter = createWhatsAppContactsAdapter({
    gateway,
    conversationNumber: async () => (opts.number === undefined ? '972501234567' : opts.number),
    screenshotFile: opts.screenshotFile ?? (async () => null),
    recordOutbound: async (b, i) => {
      recorded.push({ b, i });
    },
  });
  return { gateway, adapter, recorded };
}

describe('whatsapp-contacts adapter', () => {
  it('sends text to the digits key and records it', async () => {
    const fake = createFakeGateway();
    const { adapter, recorded } = setup({ gateway: fake });
    const r = await adapter.execute(call({ to: '+972 50-123-4567', body: 'שלום' }));
    expect(r.ok).toBe(true);
    expect(fake.sent).toEqual([{ contactId: '972501234567', body: 'שלום', idempotencyKey: 'idem-1' }]);
    expect(recorded).toHaveLength(1);
  });

  it('refuses a bad recipient', async () => {
    const { adapter, gateway } = setup();
    const r = await adapter.execute(call({ to: '0501234567', body: 'x' }));
    expect(r).toMatchObject({ ok: false, code: 'bad_recipient', retryable: false });
    expect((gateway as ReturnType<typeof createFakeGateway>).sent).toHaveLength(0);
  });

  it('refuses a reply whose conversation belongs to another number', async () => {
    const { adapter } = setup({ number: '972509999999' });
    const r = await adapter.execute(call({ to: '+972501234567', body: 'x', conversationId: 'C1' }));
    expect(r).toMatchObject({ ok: false, code: 'reply_recipient_mismatch' });
  });

  it('refuses a reply to an unknown conversation', async () => {
    const { adapter } = setup({ number: null });
    const r = await adapter.execute(call({ to: '+972501234567', body: 'x', conversationId: 'C1' }));
    expect(r).toMatchObject({ ok: false, code: 'reply_recipient_mismatch' });
  });

  it('accepts a matching conversation', async () => {
    const { adapter } = setup();
    expect((await adapter.execute(call({ to: '+972501234567', body: 'x', conversationId: 'C1' }))).ok).toBe(true);
  });

  it('refuses an attachment that was not resolved', async () => {
    const { adapter } = setup();
    const r = await adapter.execute(call({ to: '+972501234567', body: 'x', attachDocumentId: 'D1' }));
    expect(r).toMatchObject({ ok: false, code: 'attachment_missing' });
  });

  it('sends a file with the body as caption', async () => {
    const fake = createFakeGateway();
    const files: unknown[] = [];
    const gateway: WhatsAppGateway = {
      ...fake,
      sendFile: async (i) => {
        files.push(i);
        return { messageId: 'M', state: 'sent' };
      },
    };
    const { adapter } = setup({ gateway });
    const r = await adapter.execute(
      call(
        { to: '+972501234567', body: 'הנה', attachDocumentId: 'D1' },
        { attachments: [{ documentId: 'D1', filename: 'a.pdf', mediaType: 'application/pdf', bytes: Buffer.from('x') }] },
      ),
    );
    expect(r.ok).toBe(true);
    expect(files).toMatchObject([{ contactId: '972501234567', caption: 'הנה', filename: 'a.pdf' }]);
  });

  it('refuses an attachment whose document id is not the one named', async () => {
    const { adapter } = setup();
    const r = await adapter.execute(
      call(
        { to: '+972501234567', body: 'x', attachDocumentId: 'D1' },
        { attachments: [{ documentId: 'D2', filename: 'a.pdf', mediaType: 'application/pdf', bytes: Buffer.from('x') }] },
      ),
    );
    expect(r).toMatchObject({ ok: false, code: 'attachment_missing' });
  });

  it('refuses an attachment present when none was named', async () => {
    const { adapter } = setup();
    const r = await adapter.execute(
      call({ to: '+972501234567', body: 'x' }, { attachments: [{ documentId: 'D1', filename: 'a.pdf', mediaType: 'application/pdf', bytes: Buffer.from('x') }] }),
    );
    expect(r).toMatchObject({ ok: false, code: 'attachment_missing' });
  });

  it('maps a rejected send to whatsapp_rejected, not retryable', async () => {
    const fake = createFakeGateway();
    fake.failNextSend();
    const { adapter } = setup({ gateway: fake });
    expect(await adapter.execute(call({ to: '+972501234567', body: 'x' }))).toMatchObject({
      ok: false,
      code: 'whatsapp_rejected',
      retryable: false,
    });
  });

  it('thrown gateway error is delivery_unknown and not retryable', async () => {
    const fake = createFakeGateway();
    fake.throwNextSend();
    const { adapter } = setup({ gateway: fake });
    expect(await adapter.execute(call({ to: '+972501234567', body: 'x' }))).toMatchObject({
      ok: false,
      code: 'delivery_unknown',
      retryable: false,
    });
  });
});

describe('whatsapp-contacts adapter — research screenshot (task 12)', () => {
  const dir = join(webShotDir('biz-1'), 'RUN-1');
  const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
  afterEach(async () => {
    await rm(webShotDir('biz-1'), { recursive: true, force: true });
  });

  async function shot(bytes: Buffer, declared: Buffer = bytes): Promise<ShotLookup> {
    await mkdir(dir, { recursive: true });
    const path = join(dir, 'SHOT-1.png');
    await writeFile(path, bytes);
    return async (b, id) => (b === 'biz-1' && id === 'SHOT-1' ? { path, sha256: sha(declared) } : null);
  }

  it('sends the PNG re-read from disk, with the body as caption', async () => {
    const bytes = Buffer.from('png!');
    const sent: { bytes: Buffer; mediaType: string; caption: string }[] = [];
    const gateway: WhatsAppGateway = {
      ...createFakeGateway(),
      sendFile: async (i) => {
        sent.push(i);
        return { messageId: 'M', state: 'sent' };
      },
    };
    const { adapter } = setup({ gateway, screenshotFile: await shot(bytes) });
    const r = await adapter.execute(call({ to: '+972501234567', body: 'טיסה', attachScreenshotId: 'SHOT-1' }));
    expect(r.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.mediaType).toBe('image/png');
    expect(sent[0]!.caption).toBe('טיסה');
    expect(Buffer.from(sent[0]!.bytes).equals(bytes)).toBe(true);
  });

  it('adapter refuses a changed file', async () => {
    const { adapter } = setup({ screenshotFile: await shot(Buffer.from('tampered'), Buffer.from('original')) });
    const r = await adapter.execute(call({ to: '+972501234567', body: 'טיסה', attachScreenshotId: 'SHOT-1' }));
    expect(r).toMatchObject({ ok: false, code: 'attachment_hash_mismatch', retryable: false });
  });

  it('refuses a stored path outside the business screenshot folder', async () => {
    const outside = join(webShotDir('biz-2'), 'RUN-1');
    await mkdir(outside, { recursive: true });
    const path = join(outside, 'SHOT-1.png');
    const bytes = Buffer.from('png!');
    await writeFile(path, bytes);
    try {
      const { adapter } = setup({ screenshotFile: async () => ({ path, sha256: sha(bytes) }) });
      const r = await adapter.execute(call({ to: '+972501234567', body: 'טיסה', attachScreenshotId: 'SHOT-1' }));
      expect(r).toMatchObject({ ok: false, code: 'attachment_not_found' });
    } finally {
      await rm(webShotDir('biz-2'), { recursive: true, force: true });
    }
  });

  it('refuses an unknown screenshot, and a step naming both a screenshot and a document', async () => {
    const { adapter } = setup({ screenshotFile: await shot(Buffer.from('png!')) });
    const unknown = await adapter.execute(call({ to: '+972501234567', body: 'x', attachScreenshotId: 'SHOT-NOPE' }));
    expect(unknown).toMatchObject({ ok: false, code: 'attachment_not_found' });
    const both = await adapter.execute(call({ to: '+972501234567', body: 'x', attachScreenshotId: 'SHOT-1', attachDocumentId: 'DOC-1' }));
    expect(both).toMatchObject({ ok: false, code: 'wa_attachment_conflict' });
  });
});

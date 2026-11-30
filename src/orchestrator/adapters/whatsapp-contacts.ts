import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { z } from 'zod';
import { WA_ATTACHMENT_CONFLICT_CODE, WA_ATTACHMENT_CONFLICT_HE, WA_SCREENSHOT_NOT_BOUND_CODE, WA_SCREENSHOT_NOT_BOUND_HE } from '../../domain/wa-attachment.js';
import { webShotDir } from '../../tenancy/paths.js';
import { authorityNumberKey } from '../../governance/principal-number.js';
import type { WhatsAppGateway } from '../../whatsapp/gateway.js';
import type { AdapterCall, AdapterResult, ExternalAdapter } from './types.js';

export const WHATSAPP_CONTACTS_ADAPTER_SYSTEM = 'whatsapp-contacts';

export interface WhatsAppContactsOptions {
  gateway: WhatsAppGateway;
  /** The number a stored conversation belongs to, or `null` when unknown — scoped by business, injected so the adapter holds no DB handle. */
  conversationNumber: (businessId: string, conversationId: string) => Promise<string | null>;
  /**
   * A research screenshot of this business by id (`screenshotById`): its
   * absolute path and the hash recorded when it was taken. `runPlan` has
   * already bound the id to the job (`screenshotOfJob`); the adapter re-reads
   * the bytes from disk and re-hashes them (Task 12).
   */
  screenshotFile: (businessId: string, shotId: string) => Promise<{ path: string; sha256: string } | null>;
  /** Records the outbound message for the conversation history. */
  recordOutbound: (
    businessId: string,
    input: { body: string; jobId: string | null; recipientNumber: string },
  ) => Promise<void>;
}

const Input = z.object({
  to: z.string(),
  body: z.string().min(1),
  conversationId: z.string().min(1).optional(),
  sendAt: z.string().optional(),
  attachDocumentId: z.string().min(1).optional(),
  attachScreenshotId: z.string().min(1).optional(),
});

/** Screenshots are PNGs the runner wrote; nothing bigger than this is sent. */
const MAX_SCREENSHOT_BYTES = 20 * 1024 * 1024;

function refuse(code: string, message: string, retryable = false): AdapterResult {
  return { ok: false, retryable, code, message };
}

/**
 * Sends a WhatsApp message to a client or supplier. Returns a result, never
 * throws. `sendAt` is the job's scheduling concern (it wakes the step at that
 * time); the adapter itself only ever sends now.
 *
 * A thrown gateway error is `delivery_unknown` and NOT retryable: the message
 * may already have left, and a blind retry would double-send.
 */
export function createWhatsAppContactsAdapter(options: WhatsAppContactsOptions): ExternalAdapter {
  const { gateway } = options;
  return {
    system: WHATSAPP_CONTACTS_ADAPTER_SYSTEM,
    channel: 'api',
    serves: ['wa.send_message'],
    async execute(call: AdapterCall): Promise<AdapterResult> {
      const parsed = Input.safeParse(call.input);
      if (!parsed.success) return refuse('bad_input', 'פרטי ההודעה אינם תקינים.');
      const input = parsed.data;
      const key = authorityNumberKey(input.to);
      if (key === null) return refuse('bad_recipient', 'מספר הנמען אינו תקין — נדרש מספר בינלאומי עם +.');

      if (input.conversationId !== undefined) {
        let stored: string | null;
        try {
          stored = await options.conversationNumber(call.businessId, input.conversationId);
        } catch {
          return refuse('reply_target_lookup_failed', 'לא ניתן היה לאמת את השיחה. נסו שוב.', true);
        }
        if (stored === null || authorityNumberKey(`+${stored.replace(/^\+/, '')}`) !== key) {
          return refuse('reply_recipient_mismatch', 'המספר אינו תואם לשיחה שאליה מגיבים.');
        }
      }

      if (input.attachScreenshotId !== undefined && input.attachDocumentId !== undefined) {
        return refuse(WA_ATTACHMENT_CONFLICT_CODE, WA_ATTACHMENT_CONFLICT_HE);
      }
      // A research screenshot rides only an initiated send (Task 12).
      if (input.attachScreenshotId !== undefined && input.conversationId !== undefined) {
        return refuse(WA_SCREENSHOT_NOT_BOUND_CODE, WA_SCREENSHOT_NOT_BOUND_HE);
      }
      // Exactly one attachment, and it must be the very document named.
      if (input.attachDocumentId === undefined && call.attachments.length > 0) {
        return refuse('attachment_missing', 'צורף קובץ שלא אושר לשליחה.');
      }
      let file: { filename: string; mediaType: string; bytes: Buffer } | undefined =
        input.attachDocumentId !== undefined ? call.attachments[0] : undefined;
      if (input.attachDocumentId !== undefined && (call.attachments.length !== 1 || file === undefined || call.attachments[0]?.documentId !== input.attachDocumentId)) {
        return refuse('attachment_missing', 'הקובץ שאושר לשליחה לא נמצא או אינו הקובץ שצוין.');
      }
      if (input.attachScreenshotId !== undefined) {
        const shot = await readScreenshot(options, call.businessId, input.attachScreenshotId);
        if (!shot.ok) return refuse(shot.code, shot.message);
        file = { filename: 'screenshot.png', mediaType: 'image/png', bytes: shot.bytes };
      }
      if (file !== undefined && gateway.sendFile === undefined) {
        return refuse('attachment_unsupported', 'ערוץ הוואטסאפ אינו תומך בשליחת קבצים.');
      }

      let result: { messageId: string; state: 'sent' | 'queued' | 'rejected' };
      try {
        result =
          file !== undefined && gateway.sendFile !== undefined
            ? await gateway.sendFile({
                contactId: key,
                filename: file.filename,
                mediaType: file.mediaType,
                bytes: file.bytes,
                caption: input.body,
                idempotencyKey: call.idempotencyKey,
              })
            : await gateway.sendMessage({ contactId: key, body: input.body, idempotencyKey: call.idempotencyKey });
      } catch {
        return {
          ok: false,
          retryable: false,
          code: 'delivery_unknown',
          message: 'לא ידוע אם ההודעה נשלחה — לא נשלח שוב אוטומטית.',
        };
      }
      if (result.state === 'rejected') return refuse('whatsapp_rejected', 'הוואטסאפ דחה את ההודעה.');

      try {
        await options.recordOutbound(call.businessId, { body: input.body, jobId: null, recipientNumber: key });
      } catch {
        // The message left; a history write failing must not turn a delivery into a failure.
        console.error('whatsapp-contacts: could not record the outbound message in the history');
      }
      return { ok: true, output: { messageId: result.messageId, state: result.state }, externalId: result.messageId };
    },
  };
}

const SHOT_NOT_FOUND = 'צילום המסך לא נמצא — ההודעה לא נשלחה.';

/**
 * The approved screenshot's bytes, or a refusal: the row must exist in this
 * business, its path must sit under `webShotDir(businessId)` (a row pointing
 * anywhere else is never read), and the bytes on disk must hash to the value
 * recorded when the shot was taken — a changed file is never sent.
 */
async function readScreenshot(
  options: WhatsAppContactsOptions,
  businessId: string,
  shotId: string,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; code: string; message: string }> {
  let row: { path: string; sha256: string } | null;
  try {
    row = await options.screenshotFile(businessId, shotId);
  } catch {
    return { ok: false, code: 'attachment_not_found', message: SHOT_NOT_FOUND };
  }
  if (row === null) return { ok: false, code: 'attachment_not_found', message: SHOT_NOT_FOUND };
  const root = resolve(webShotDir(businessId));
  const path = resolve(row.path);
  if (!path.startsWith(root + sep)) return { ok: false, code: 'attachment_not_found', message: SHOT_NOT_FOUND };
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch {
    return { ok: false, code: 'attachment_not_found', message: SHOT_NOT_FOUND };
  }
  if (bytes.length > MAX_SCREENSHOT_BYTES) {
    return { ok: false, code: 'attachment_too_large', message: 'צילום המסך גדול מדי לשליחה — ההודעה לא נשלחה.' };
  }
  if (createHash('sha256').update(bytes).digest('hex') !== row.sha256) {
    return { ok: false, code: 'attachment_hash_mismatch', message: 'צילום המסך השתנה מאז שאושר — ההודעה לא נשלחה.' };
  }
  return { ok: true, bytes };
}

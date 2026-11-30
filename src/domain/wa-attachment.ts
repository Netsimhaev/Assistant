/**
 * A WhatsApp attachment belongs to a contact-card reply, and only there.
 *
 * `attachDocumentId` on `wa.send_message` is honoured only when the payload
 * also carries a real `conversationId` (own key, non-empty string): the card
 * path sets it from a tier-2 source the drafter was shown in that very run
 * (ruling R11c). An owner-ordered message (no conversation) that names a
 * stored document could name ANY document of the business — a file a
 * stranger mailed in included — and its "yes" skips gate stages 5–9. So the
 * instruction door, the re-ask and `runPlan` all refuse that shape.
 *
 * Own-key reads only, like every routing read: an inherited
 * `conversationId` must not make an attachment acceptable.
 */
export function waCarriesAttachment(input: Record<string, unknown>): boolean {
  return Object.hasOwn(input, 'attachDocumentId');
}

export function waCarriesConversation(input: Record<string, unknown>): boolean {
  if (!Object.hasOwn(input, 'conversationId')) return false;
  const v = input['conversationId'];
  return typeof v === 'string' && v !== '';
}

/** True when a `wa.send_message` payload names a file but no conversation. */
export function waAttachmentWithoutConversation(toolName: string, input: Record<string, unknown>): boolean {
  return toolName === 'wa.send_message' && waCarriesAttachment(input) && !waCarriesConversation(input);
}

export const WA_ATTACHMENT_WITHOUT_CONVERSATION_CODE = 'wa_attachment_without_conversation';
/**
 * A file named on a step whose job is not the current card of the named
 * conversation (or the conversation is no longer `carded`). Refused in
 * `runPlan` before a byte is read: a real conversation id on an
 * owner-ordered job refines to `whatsapp.reply`, but it is not a card.
 */
export const WA_ATTACHMENT_NOT_CARD_CODE = 'wa_attachment_not_card';
export const WA_ATTACHMENT_WITHOUT_CONVERSATION_HE =
  'אפשר לצרף קובץ להודעת וואטסאפ רק כתשובה לפנייה של איש קשר — לא בהודעה שנשלחת ביוזמתך.';

/**
 * A research screenshot on an owner-initiated WhatsApp (isolated browser,
 * Task 12) — the one narrow exception to "an initiated message never carries
 * a file". `attachScreenshotId` is its own key, never `attachDocumentId`: it
 * may name only a `web_screenshots` row of the research run whose
 * `screenshot_job_id` is THIS job (`screenshotOfJob`, `src/web/store.ts`),
 * built by `buildScreenshotQuestion` and shown in the confirmation echo. A
 * step naming both keys, or a screenshot on a conversation reply, is refused.
 */
export function waCarriesScreenshot(input: Record<string, unknown>): boolean {
  return Object.hasOwn(input, 'attachScreenshotId');
}

/** The screenshot id a payload names (own key, non-empty string), or null. */
export function waScreenshotId(input: Record<string, unknown>): string | null {
  if (!Object.hasOwn(input, 'attachScreenshotId')) return null;
  const v = input['attachScreenshotId'];
  return typeof v === 'string' && v !== '' ? v : null;
}

export const WA_SCREENSHOT_NOT_BOUND_CODE = 'wa_screenshot_not_bound';
export const WA_SCREENSHOT_NOT_BOUND_HE =
  'אפשר לצרף צילום מסך להודעת וואטסאפ רק מתוך שאלת השליחה שנבנתה בסוף המחקר שצילם אותו.';
export const WA_ATTACHMENT_CONFLICT_CODE = 'wa_attachment_conflict';
export const WA_ATTACHMENT_CONFLICT_HE = 'הודעת וואטסאפ יכולה לצרף צילום מסך או מסמך — לא את שניהם.';

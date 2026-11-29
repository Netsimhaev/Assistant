/** The payload of the `web.research` step — one schema for the handler and the planner's pre-check. */
import { z } from 'zod';

export const DEFAULT_MAX_SITES = 6;

export const WebResearchInput = z
  .object({
    question: z.string().min(1).max(1000),
    constraints: z.string().max(1000).optional(),
    maxSites: z.number().int().min(1).max(10).default(DEFAULT_MAX_SITES),
    sendScreenshotTo: z.string().min(1).optional(),
  })
  .strict();
export type WebResearchInput = z.infer<typeof WebResearchInput>;

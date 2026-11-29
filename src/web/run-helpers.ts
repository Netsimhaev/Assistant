/** Small helpers of one research run (`run-one.ts`): the pausable deadline and the captcha backstop. */
import type { VerifiedFindings } from './findings.js';

/** A countdown that can be paused (while a human solves a CAPTCHA) and resumed. */
export class PausableTimer {
  private remaining: number;
  private startedAt = 0;
  private handle: ReturnType<typeof setTimeout> | null = null;
  constructor(
    ms: number,
    private readonly fire: () => void,
  ) {
    this.remaining = ms;
  }
  start(): void {
    if (this.handle !== null || this.remaining <= 0) return;
    this.startedAt = Date.now();
    this.handle = setTimeout(() => {
      this.handle = null;
      this.remaining = 0;
      this.fire();
    }, this.remaining);
  }
  pause(): void {
    if (this.handle === null) return;
    clearTimeout(this.handle);
    this.handle = null;
    this.remaining -= Date.now() - this.startedAt;
  }
  clear(): void {
    if (this.handle !== null) clearTimeout(this.handle);
    this.handle = null;
    this.remaining = 0;
  }
}

export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * A site the agent asked a human about and that was not solved is reported
 * blocked: captcha even if the agent forgot to say so — the code, not the
 * model, has the last word on what was not checked.
 */
export function withSkippedCaptchas(f: VerifiedFindings, skippedHosts: ReadonlySet<string>): VerifiedFindings {
  const blocked = [...f.blocked];
  for (const host of skippedHosts) {
    const reported = f.items.some((i) => hostOf(i.url) === host) || blocked.some((b) => b.site.includes(host));
    if (!reported) blocked.push({ site: host, reason: 'captcha' });
  }
  return blocked.length === f.blocked.length ? f : { ...f, blocked };
}

/**
 * Keeps the YouTube extractor's Innertube session from going stale.
 *
 * `YoutubeSabrExtractor.activate()` builds its Innertube instance once, and with
 * it the YouTube player script. Every stream depends on that player: the
 * signature timestamp sent with each /player request and the `n` transform
 * applied to each streaming URL both come from it. Nothing ever replaced it, so
 * the bot kept whichever player YouTube served on the day the process started.
 * Once YouTube stops accepting that player, every SABR stream is refused with
 * 403 on its first segment: ten retries, about a minute, zero bytes.
 *
 * Reproduced on 2026-12-09 by pinning the player. The 2026-10-13 player
 * (sts 20738) and the 2026-06-29 one (sts 20632) both produced the production
 * log exactly, while the current player (sts 20793) played the same video in 6s.
 * A restart fetches a fresh player, which is why restarting always "fixed" it,
 * why it kept coming back, and why the smoke canary - a fresh process on every
 * run - could never see it.
 *
 * Only the policy lives here, apart from the extractor: `renew` and the clock
 * are injected, so it is testable without the network.
 */

export interface SessionRenewerOptions {
    /**
     * Builds a new session and swaps it in. When it throws, the old session must
     * still be in place - which `YoutubeSabrExtractor.activate()` guarantees,
     * since it assigns its field only after `Innertube.create()` resolves.
     */
    renew: () => Promise<void>;
    /** Age after which the next search or stream renews the session first. */
    maxAgeMs?: number;
    /**
     * Minimum gap between renewal attempts. When YouTube is down or refusing
     * this IP outright, a new session cannot help, and one attempt a minute is
     * plenty.
     */
    cooldownMs?: number;
    /** How long a caller waits for a renewal before going ahead with the old session. */
    waitTimeoutMs?: number;
    now?: () => number;
    log?: Pick<Console, 'log' | 'warn'>;
}

export interface SessionRenewer {
    /** Records that a session was just created. Call after `activate()`. */
    markRenewed(): void;
    /** Records that YouTube refused the session, and starts replacing it at once. */
    invalidate(reason: string): void;
    /** Renews first when the session is too old or was refused. Never throws. */
    ensureFresh(): Promise<void>;
    /** Stops renewing, so a deactivated extractor is not quietly brought back. */
    stop(): void;
}

/**
 * An hour. A renewal costs one small /iframe_api request, plus a player
 * download only when YouTube has actually published a new one, so there is no
 * reason to let the session get anywhere near the weeks it takes YouTube to
 * retire a player.
 */
export const DEFAULT_SESSION_MAX_AGE_MS = 60 * 60 * 1000;
export const DEFAULT_RENEWAL_COOLDOWN_MS = 60 * 1000;
export const DEFAULT_RENEWAL_WAIT_TIMEOUT_MS = 15 * 1000;

async function waitAtMost(promise: Promise<void>, ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([promise, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
    } finally {
        clearTimeout(timer);
    }
}

export function createSessionRenewer(options: SessionRenewerOptions): SessionRenewer {
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_SESSION_MAX_AGE_MS;
    const cooldownMs = options.cooldownMs ?? DEFAULT_RENEWAL_COOLDOWN_MS;
    const waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_RENEWAL_WAIT_TIMEOUT_MS;
    const now = options.now ?? Date.now;
    const log = options.log ?? console;

    /** When the current session was created. Null before activation and after stop(). */
    let renewedAt: number | null = null;
    let refusedBecause: string | null = null;
    let lastAttemptAt = Number.NEGATIVE_INFINITY;
    let inFlight: Promise<void> | null = null;

    function reasonToRenew(): string | null {
        if (renewedAt === null) {
            return null;
        }
        if (refusedBecause !== null) {
            return refusedBecause;
        }
        const ageMs = now() - renewedAt;
        return ageMs >= maxAgeMs ? `session is ${Math.round(ageMs / 60_000)} min old` : null;
    }

    function startIfDue(): void {
        if (inFlight) {
            return;
        }
        const reason = reasonToRenew();
        if (reason === null || now() - lastAttemptAt < cooldownMs) {
            return;
        }

        const startedAt = now();
        lastAttemptAt = startedAt;
        inFlight = (async () => {
            try {
                await options.renew();
                // stop() may have run while this was in flight.
                if (renewedAt !== null) {
                    renewedAt = now();
                    refusedBecause = null;
                }
                log.log(`[YouTube] Session renewed in ${now() - startedAt}ms (${reason}).`);
            } catch (error) {
                log.warn(`[YouTube] Session renewal failed (${reason}); keeping the old session.`, error);
            } finally {
                inFlight = null;
            }
        })();
    }

    return {
        markRenewed() {
            renewedAt = now();
            refusedBecause = null;
        },

        invalidate(reason) {
            if (renewedAt === null) {
                return;
            }
            refusedBecause = reason;
            startIfDue();
        },

        async ensureFresh() {
            startIfDue();
            if (inFlight) {
                await waitAtMost(inFlight, waitTimeoutMs);
            }
        },

        stop() {
            renewedAt = null;
            refusedBecause = null;
        },
    };
}

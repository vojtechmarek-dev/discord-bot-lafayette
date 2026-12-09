import { Readable } from 'node:stream';
import type {
    BaseExtractor,
    ExtractorInfo,
    ExtractorSearchContext,
    ExtractorStreamable,
    Track,
} from 'discord-player';
import { YoutubeSabrExtractor } from 'discord-player-googlevideo';
import { buildBridgeQuery } from '../bridgeQuery';
import { diagnoseStreamFailure, type StreamFailureKind } from '../streamDiagnostics';
import { createSessionRenewer } from './sessionRenewal';

/**
 * Refusals a new session can plausibly cure. `not-found` is the video's problem
 * and `network` is ours, so renewing for either would only add traffic.
 */
const RENEWABLE_FAILURES: ReadonlySet<StreamFailureKind> = new Set<StreamFailureKind>([
    'forbidden',
    'po-token',
    'no-stream-url',
    'no-ustreamer-config',
    'unknown',
]);

/**
 * The bot's YouTube extractor. Adds two things the upstream one lacks.
 *
 * **It renews its Innertube session** - see sessionRenewal.ts for why a session
 * kept for the life of the process eventually gets every stream refused with
 * 403. `super.activate()` is the only way to replace the parent's Innertube
 * instance, which is a private field, and it is safe to call again: it swaps the
 * instance in only after `Innertube.create()` resolves, so a failed renewal
 * leaves the old session working.
 *
 * **It acts as a bridge target.**
 *
 * A Spotify track has no stream of its own, so `SpotifyExtractor.stream()`
 * calls `context.requestBridge(track, this)`, which walks the extractors by
 * descending priority and asks each one for `bridge(track, sourceExtractor)`.
 * `BaseExtractor.bridge()` returns `null` by default, and the SABR extractor
 * never overrode it - while `discord-player-soundcloud` does implement it.
 *
 * That is why *every* Spotify link played SoundCloud audio, and why
 * `README.md`'s "Spotify (searches on YouTube)" was false. Implementing
 * `bridge()` here, with YouTube at a higher priority than SoundCloud, makes it
 * true - and returning `null` on failure lets `requestBridge` fall through to
 * SoundCloud, so the old behaviour remains the automatic backup.
 *
 * Note this cannot be done through Spotify's `createStream` option instead:
 * that hook is wired as `this._stream = (q) => fn(this, q)` but invoked as
 * `this._stream(info.url, info)`, so the wrapper drops the second argument and
 * the callback never receives the Track - only a URL. `bridge()` gets the whole
 * Track, which is what building a decent search query requires.
 */
export class BridgingYoutubeSabrExtractor extends YoutubeSabrExtractor {
    readonly #session = createSessionRenewer({ renew: () => this.#renewSession() });

    async #renewSession(): Promise<void> {
        await super.activate();
    }

    async activate(): Promise<void> {
        await super.activate();
        this.#session.markRenewed();
    }

    async deactivate(): Promise<void> {
        this.#session.stop();
        await super.deactivate();
    }

    async handle(query: string, context: ExtractorSearchContext): Promise<ExtractorInfo> {
        await this.#session.ensureFresh();
        return super.handle(query, context);
    }

    async stream(track: Track): Promise<ExtractorStreamable> {
        await this.#session.ensureFresh();
        const streamable = await super.stream(track);
        this.#renewOnRefusal(track, streamable);
        return streamable;
    }

    /**
     * Renews as soon as YouTube refuses a stream, rather than whenever the
     * session next ages out: a retired player fails every track until it is
     * replaced. 'close' follows the extractor recording the error, because it
     * stashes `streamError` before ending the stream.
     *
     * Needs discord-player-googlevideo 0.2.8 or later. Before that a segment 403
     * reached the extractor as a stream 'error' event, which ended the stream
     * without recording anything - so no YouTube failure was ever diagnosed,
     * including every one on 2026-12-08.
     */
    #renewOnRefusal(track: Track, streamable: ExtractorStreamable): void {
        if (!(streamable instanceof Readable)) {
            return;
        }
        streamable.once('close', () => {
            const diagnosis = diagnoseStreamFailure(track.metadata);
            if (diagnosis && RENEWABLE_FAILURES.has(diagnosis.kind)) {
                this.#session.invalidate(`YouTube refused ${track.url}: ${diagnosis.kind}`);
            }
        });
    }

    async bridge(track: Track, _sourceExtractor: BaseExtractor | null): Promise<ExtractorStreamable | null> {
        const query = buildBridgeQuery(track.title, track.author);
        if (!query) {
            return null;
        }

        try {
            const info = await this.handle(query, { requestedBy: track.requestedBy });
            const candidate = info.tracks[0];

            if (!candidate) {
                console.warn(`[EXTRACTORS] YouTube bridge found nothing for "${query}"`);
                return null;
            }

            const stream = await this.stream(candidate);

            // Recorded so the caller (and the smoke canary) can assert which
            // source actually supplied the audio.
            track.bridgedTrack = candidate;

            console.log(`[EXTRACTORS] Bridged "${track.title}" via YouTube: "${candidate.title}"`);
            return stream;
        } catch (error) {
            // Deliberately swallowed: returning null lets requestBridge try the
            // next extractor rather than failing the whole track.
            console.warn(`[EXTRACTORS] YouTube bridge failed for "${query}":`, error);
            return null;
        }
    }
}

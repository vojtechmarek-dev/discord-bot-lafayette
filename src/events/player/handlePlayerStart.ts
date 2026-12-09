import type { GuildQueue, Track } from 'discord-player';
import { confirmPlayback } from '../../utils/helpers/playbackWatchdog';
import { CONFIRM_TIMEOUT_MS, MIN_REAL_AUDIO_MS } from '../../utils/helpers/playbackThresholds';
import { defaultStreamFailureMessage, diagnoseStreamFailure } from '../../utils/helpers/streamDiagnostics';
import { getAmbienceState } from '../../utils/helpers/queueFactory';
import { sourceFromExtractorId } from '../../utils/helpers/extractors';
import { recordPlaybackOutcome } from '../../utils/helpers/sourceMonitor';
import { announce } from './announce';

/**
 * `playerStart` only means a stream object was handed to the voice connection. The
 * YouTube SABR extractor resolves its stream before fetching any segment, so a 403
 * on the segments ends the stream with zero bytes *after* `playerStart` fired and
 * without emitting `playerError`. Announcing playback on `playerStart` alone is
 * therefore a lie, and it is what hides the breakage from the smoke canary too.
 *
 * The watchdog is bound to `track`, so a handler whose track gets skipped inside
 * the confirmation window reports 'superseded' and stays quiet rather than
 * announcing the wrong title or skipping somebody else's track.
 */
export async function handlePlayerStart(queue: GuildQueue, track: Track): Promise<void> {
    /**
     * Ambience loops with repeatMode TRACK, so playerStart fires on every
     * pass. Announcing each one would spam the channel, and the watchdog this
     * function exists for guards against extractors that resolve a stream
     * before fetching bytes - which a local file has already ruled out by the
     * time AttachmentExtractor confirmed the file exists.
     */
    const ambience = getAmbienceState(queue);
    if (ambience) {
        console.log(`[Player] Ambience loop: ${ambience.label}`);
        return;
    }

    const result = await confirmPlayback(queue, track);

    // Credit the extractor that actually supplied the audio: for a bridged
    // Spotify track that is YouTube, not Spotify.
    const source = sourceFromExtractorId(
        track.bridgedExtractor?.identifier ?? track.extractor?.identifier,
    );

    if (result.confirmed) {
        if (source) {
            recordPlaybackOutcome(queue.player.client, source, true);
        }
        await announce(queue, `▶️ Zvuková sekvence inicializována: **${track.title}** od ${track.author}!`);
        return;
    }

    // A newer track took over. Whatever happened is that handler's business.
    if (result.reason === 'superseded') {
        console.warn(`[Player] Stale playback watchdog for ${track.title}; a different track is playing now.`);
        return;
    }

    if (result.reason === 'aborted') {
        return;
    }

    // The extractor stashes the real cause on the track metadata, which nothing
    // used to read - so the log said "source likely rejected the stream" while
    // the actual reason sat one property away. For a bridged Spotify track it
    // sits on the YouTube candidate that did the streaming.
    const diagnosis =
        diagnoseStreamFailure(track.metadata) ?? diagnoseStreamFailure(track.bridgedTrack?.metadata);

    // 'ended' means the queue moved on by itself, so there is nothing to skip.
    // Usually that is a stop with nothing to report either - but it is also
    // exactly how a refused YouTube stream looks: playerStart does not fire
    // while the stream is still buffering, so the watchdog starts only when the
    // zero-byte stream hits EOF once the extractor's retries run out - a minute
    // or more - and finds the track already gone. The 2026-12-08 outage took this branch and was logged as a
    // warning, nothing else. A recorded stream error tells the two apart.
    if (result.reason === 'ended') {
        if (!diagnosis) {
            console.warn(`[Player] Track ended before producing audio: ${track.title} (${track.url})`);
            return;
        }
        if (source) {
            recordPlaybackOutcome(queue.player.client, source, false, diagnosis.kind);
        }
        console.error(
            `[Player] Stream for ${track.title} (${track.url}) ended without audio. ` +
            `Cause [${diagnosis.kind}]: ${diagnosis.message}`,
        );
        await announce(queue, `❌ **${track.title}** se nepodařilo přehrát – ${diagnosis.userMessage}`);
        return;
    }

    // Stalled.
    if (source) {
        recordPlaybackOutcome(queue.player.client, source, false, diagnosis?.kind);
    }

    console.error(
        `[Player] No audio after ${CONFIRM_TIMEOUT_MS}ms for ${track.title} (${track.url}); ` +
        `streamTime=${result.streamTimeMs}ms, required=${MIN_REAL_AUDIO_MS}ms. ` +
        (diagnosis
            ? `Cause [${diagnosis.kind}]: ${diagnosis.message}`
            : 'No streamError was recorded by the extractor.'),
    );

    await announce(
        queue,
        `❌ **${track.title}** se nepodařilo přehrát – ${diagnosis?.userMessage ?? defaultStreamFailureMessage()} Přeskakuji.`,
    );

    try {
        if (!queue.deleted) {
            queue.node.skip();
        }
    } catch (error) {
        console.error('[Player] Failed to skip stalled track:', error);
    }
}

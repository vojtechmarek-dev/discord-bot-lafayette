/**
 * Streams SoundCloud through discord-player's FFmpeg instead of the library.
 *
 * SoundCloud stopped serving MP3. In December 2026 every track checked offered
 * only AAC over HLS (aac_160k, aac_96k) plus an adaptive master playlist
 * (abr_sq). With no progressive file, discord-player-soundcloud's stream()
 * falls back to soundcloud.ts's HLS path, which downloads the whole track with
 * a blocking `spawnSync` of ffmpeg and then reads it into memory. The bot froze
 * for the entire download (3 s for a 4-minute track, longer for the hour-long
 * mixes a search like "lofi hip hop" returns), and the smoke canary's
 * SoundCloud leg failed. The parent also swallowed every cause into "Could not
 * extract stream from this track source".
 *
 * So the extractor picks a transcoding and resolves its URL itself.
 * discord-player passes a URL to FFmpeg, which reads HLS natively and streams
 * it, so playback starts after the first segment.
 */

/** The fields of a soundcloud.ts transcoding read here. */
export interface SoundcloudTranscodingLike {
    url: string;
    preset?: string;
    quality?: string;
    format: { protocol: string; mime_type: string };
}

/** The parts of the extractor's soundcloud.ts client used here. */
export interface SoundcloudClientLike {
    tracks: {
        get(url: string): Promise<{ policy?: string; media?: { transcodings?: SoundcloudTranscodingLike[] } }>;
    };
    api: {
        getClientId(reset?: boolean): Promise<string>;
        readonly headers: Record<string, string>;
    };
}

// Encrypted HLS (ctr-encrypted-hls, cbc-encrypted-hls) is DRM FFmpeg cannot read.
const READABLE_PROTOCOLS = new Set(['progressive', 'hls']);
const QUALITY_ORDER = ['hq', 'sq', 'lq'];
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * A plain file is cheapest for FFmpeg. A single HLS rendition beats the
 * adaptive master playlist, so the quality is chosen here, not by FFmpeg.
 */
function kindRank(transcoding: SoundcloudTranscodingLike): number {
    if (transcoding.format.protocol === 'progressive') {
        return 0;
    }
    return /mpegurl/i.test(transcoding.format.mime_type) ? 2 : 1;
}

function qualityRank(transcoding: SoundcloudTranscodingLike): number {
    const rank = QUALITY_ORDER.indexOf(transcoding.quality ?? '');
    return rank === -1 ? QUALITY_ORDER.length : rank;
}

/** The transcoding FFmpeg should read, or null when there is none it can. */
export function pickTranscoding<T extends SoundcloudTranscodingLike>(transcodings: readonly T[]): T | null {
    const readable = transcodings.filter((transcoding) => READABLE_PROTOCOLS.has(transcoding.format.protocol));
    readable.sort((a, b) => kindRank(a) - kindRank(b) || qualityRank(a) - qualityRank(b));
    return readable[0] ?? null;
}

/**
 * Resolves the media URL of a SoundCloud track page, ready for FFmpeg. Every
 * failure names its cause, so a failed play or canary leg says what went wrong.
 */
export async function resolveStreamUrl(client: SoundcloudClientLike, trackUrl: string): Promise<string> {
    const info = await client.tracks.get(trackUrl).catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`SoundCloud could not resolve ${trackUrl}: ${reason}`);
    });

    const transcodings = info.media?.transcodings ?? [];
    const chosen = pickTranscoding(transcodings);
    if (!chosen) {
        const offered = transcodings.map((t) => `${t.preset ?? '?'} (${t.format.protocol})`).join(', ') || 'none';
        throw new Error(
            `SoundCloud offers no stream FFmpeg can read for ${trackUrl} (policy ${info.policy ?? 'unknown'}; offered: ${offered}).`,
        );
    }

    // The transcoding URL answers with JSON naming the media URL. SoundCloud
    // rotates client IDs, so a refusal is retried once with a fresh one, as
    // soundcloud.ts does.
    let response = await requestStreamUrl(client, chosen.url, false);
    if (response.status === 401 || response.status === 403) {
        response = await requestStreamUrl(client, chosen.url, true);
    }
    if (!response.ok) {
        throw new Error(`SoundCloud refused the ${chosen.preset ?? 'chosen'} stream for ${trackUrl}: HTTP ${response.status}.`);
    }

    const { url } = (await response.json()) as { url?: unknown };
    if (typeof url !== 'string') {
        throw new Error(`SoundCloud answered without a stream URL for ${trackUrl} (${chosen.preset ?? 'chosen'}).`);
    }
    return url;
}

async function requestStreamUrl(
    client: SoundcloudClientLike,
    transcodingUrl: string,
    freshClientId: boolean,
): Promise<Response> {
    const url = new URL(transcodingUrl);
    url.searchParams.set('client_id', await client.api.getClientId(freshClientId));
    return fetch(url, { headers: client.api.headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

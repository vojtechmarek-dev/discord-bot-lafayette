import type { Track } from 'discord-player';
import { SoundcloudExtractor } from 'discord-player-soundcloud';
import { SpotifyExtractor } from 'discord-player-spotify';
import { urlSource } from '../queryRouter';
import { resolveStreamUrl } from './soundcloudStream';

/**
 * SoundCloud and Spotify both ship a greedy `validate()`:
 *
 *     return !isUrl(query) || [<their own regexes>].some((r) => r.test(query));
 *
 * The `!isUrl(query)` arm means each of them claims *every* plain-text query.
 * With equal priority the winner is decided by registration order, so which
 * source answers `/play tavern music` was an accident of array position rather
 * than a decision - and bumping Spotify's priority would silently turn text
 * search into Spotify metadata lookups.
 *
 * These subclasses narrow `validate()` to "is this a URL I actually own".
 * Plain text then reaches an extractor only through an explicit protocol prefix
 * (see `routeQuery`), which discord-player binds *before* it calls `validate()`
 * at all - so text search still works, it just stops being decided by luck.
 *
 * Both keep their parent's `static identifier`, so they register under the same
 * ids and nothing downstream needs to know they are subclasses.
 */

export class UrlOnlySoundcloudExtractor extends SoundcloudExtractor {
    async validate(query: string): Promise<boolean> {
        if (urlSource(query) !== 'soundcloud') {
            return false;
        }
        return super.validate(query);
    }

    /**
     * Returns the stream URL for discord-player's FFmpeg instead of letting the
     * parent download the whole track first: see soundcloudStream.ts. The
     * parent types stream() as Promise<Readable>, but BaseExtractor and
     * discord-player accept a URL string too, hence the directive.
     */
    // @ts-expect-error -- the parent's return type is narrower than BaseExtractor's.
    async stream(track: Track): Promise<string> {
        return resolveStreamUrl(this.internal, track.url);
    }
}

export class UrlOnlySpotifyExtractor extends SpotifyExtractor {
    async validate(query: string): Promise<boolean> {
        if (urlSource(query) !== 'spotify') {
            return false;
        }
        return super.validate(query);
    }
}

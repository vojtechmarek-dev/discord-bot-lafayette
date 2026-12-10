import test from "node:test";
import assert from "node:assert/strict";
import {
	pickTranscoding,
	resolveStreamUrl,
	type SoundcloudClientLike,
	type SoundcloudTranscodingLike,
} from "../src/utils/helpers/extractors/soundcloudStream";

const AAC = 'audio/mp4; codecs="mp4a.40.2"';

function transcoding(preset: string, quality: string, protocol = "hls", mimeType = AAC): SoundcloudTranscodingLike {
	return {
		url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:1/${preset}/stream/${protocol}?track_authorization=t`,
		preset,
		quality,
		format: { protocol, mime_type: mimeType },
	};
}

// What SoundCloud served for every track checked in December 2026: AAC over
// HLS and an adaptive master playlist, no MP3 at all.
const DECEMBER_2026 = [
	transcoding("aac_160k", "sq"),
	transcoding("aac_96k", "lq"),
	transcoding("abr_sq", "sq", "hls", "audio/mpegurl"),
];

test("picks the best single AAC rendition over the adaptive master playlist", () => {
	assert.equal(pickTranscoding(DECEMBER_2026)?.preset, "aac_160k");
	assert.equal(pickTranscoding([...DECEMBER_2026].reverse())?.preset, "aac_160k");
});

test("prefers a progressive MP3 file wherever SoundCloud still offers one", () => {
	const progressive = transcoding("mp3_0_0", "sq", "progressive", "audio/mpeg");

	assert.equal(pickTranscoding([...DECEMBER_2026, progressive])?.preset, "mp3_0_0");
});

test("finds nothing FFmpeg can read in encrypted HLS", () => {
	assert.equal(pickTranscoding([transcoding("aac_160k", "sq", "ctr-encrypted-hls")]), null);
	assert.equal(pickTranscoding([]), null);
});

function fakeClient(transcodings: SoundcloudTranscodingLike[]) {
	const clientIdResets: boolean[] = [];
	const client: SoundcloudClientLike = {
		tracks: { get: async () => ({ policy: "ALLOW", media: { transcodings } }) },
		api: {
			getClientId: async (reset = false) => {
				clientIdResets.push(reset);
				return reset ? "fresh-id" : "stale-id";
			},
			headers: {},
		},
	};
	return { client, clientIdResets };
}

const TRACK = "https://soundcloud.com/artist/track";

test("resolves the chosen rendition's media URL, retrying once with a fresh client ID", async (t) => {
	const { client, clientIdResets } = fakeClient(DECEMBER_2026);
	const requested: URL[] = [];
	t.mock.method(globalThis, "fetch", async (url: URL) => {
		requested.push(url);
		return url.searchParams.get("client_id") === "fresh-id"
			? Response.json({ url: "https://playback.example/aac_160k/playlist.m3u8" })
			: new Response("", { status: 401 });
	});

	assert.equal(await resolveStreamUrl(client, TRACK), "https://playback.example/aac_160k/playlist.m3u8");
	assert.deepEqual(clientIdResets, [false, true]);
	assert.ok(requested.every((url) => url.pathname.includes("/aac_160k/") && url.searchParams.has("track_authorization")));
});

test("says why a stream could not be resolved", async (t) => {
	const refused = fakeClient(DECEMBER_2026);
	t.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
	await assert.rejects(resolveStreamUrl(refused.client, TRACK), /refused the aac_160k stream .*HTTP 404/);

	const encrypted = fakeClient([transcoding("aac_160k", "sq", "ctr-encrypted-hls")]);
	await assert.rejects(resolveStreamUrl(encrypted.client, TRACK), /no stream FFmpeg can read .*aac_160k \(ctr-encrypted-hls\)/);
});

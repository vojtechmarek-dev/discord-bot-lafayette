import dotenv from 'dotenv';

dotenv.config();

const {
    DISCORD_TOKEN,
    CLIENT_ID,
    GUILD_ID,
    BOT_OWNER_ID,
    DP_FFMPEG_PATH,
    LAFAYETTE_HEALTH_CHANNEL_ID,
    LAFAYETTE_PROBE_INTERVAL_MS,
} = process.env;

console.log(`[Config] Raw BOT_OWNER_ID from process.env: ${BOT_OWNER_ID ? 'SET' : 'NOT SET'}`);

if (!GUILD_ID) {
    console.warn("[Config] Warning: GUILD_ID is not set. Slash commands will be registered globally (can take up to an hour to propagate) or you'll need to specify it during deployment.");
}

if (!BOT_OWNER_ID) {
    console.warn("[Config] Warning: BOT_OWNER_ID is not set. Owner-only commands will not function correctly.");
}

/**
 * Reads one of the bot's own credentials and throws if it is unset. They are
 * checked when read, not when this module loads, because the smoke canary
 * imports the player setup (which reads this config) but logs in as its own
 * canary bot. A load-time check failed every canary run in CI, where only the
 * canary's secrets are set.
 */
function required(name: string, value: string | undefined): string {
    if (!value) {
        throw new Error(`Missing environment variable: ${name} is required.`);
    }
    return value;
}

/**
 * How often to probe each audio source from production. Six hours by default:
 * frequent enough to notice an outage the same day, rare enough that it is not
 * itself traffic worth rate-limiting. Set to 0 to disable probing entirely.
 */
const probeInterval = Number.parseInt(LAFAYETTE_PROBE_INTERVAL_MS ?? '', 10);

export const config = {
    get DISCORD_TOKEN(): string {
        return required('DISCORD_TOKEN', DISCORD_TOKEN);
    },
    get CLIENT_ID(): string {
        return required('CLIENT_ID', CLIENT_ID);
    },
    GUILD_ID,
    BOT_OWNER_ID,
    DP_FFMPEG_PATH,
    /** Optional channel for source-health notices. Logs only when unset. */
    HEALTH_CHANNEL_ID: LAFAYETTE_HEALTH_CHANNEL_ID,
    PROBE_INTERVAL_MS: Number.isFinite(probeInterval) && probeInterval >= 0
        ? probeInterval
        : 6 * 60 * 60 * 1000,
};
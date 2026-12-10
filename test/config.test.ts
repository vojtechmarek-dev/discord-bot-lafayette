import test from "node:test";
import assert from "node:assert/strict";

// Blank, not deleted: dotenv fills only variables that are absent, so a local
// .env would otherwise supply real credentials and hide the failure. Each test
// file runs in its own process, so this reaches no other test.
process.env.DISCORD_TOKEN = "";
process.env.CLIENT_ID = "";

test("config loads without the bot's own credentials", async () => {
	// The smoke canary relies on this: it imports the player setup, which reads
	// config, but logs in as its own canary bot. See required() in src/config.ts.
	const { config } = await import("../src/config");
	assert.equal(typeof config.PROBE_INTERVAL_MS, "number");
});

test("reading a missing credential throws and names it", async () => {
	const { config } = await import("../src/config");
	assert.throws(() => config.DISCORD_TOKEN, /DISCORD_TOKEN/);
	assert.throws(() => config.CLIENT_ID, /CLIENT_ID/);
});

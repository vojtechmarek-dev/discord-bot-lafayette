import test from "node:test";
import assert from "node:assert/strict";
import {
	createSessionRenewer,
	type SessionRenewerOptions,
} from "../src/utils/helpers/extractors/sessionRenewal";

/**
 * The policy that keeps the YouTube player from going stale. Everything is
 * injected - the renewal itself and the clock - so these assert on the policy
 * rather than on timing or the network.
 */
function harness(overrides: Partial<SessionRenewerOptions> = {}) {
	let clock = 0;
	let renewals = 0;
	let behaviour: () => Promise<void> = async () => {};

	const renewer = createSessionRenewer({
		renew: () => {
			renewals += 1;
			return behaviour();
		},
		maxAgeMs: 1_000,
		cooldownMs: 100,
		waitTimeoutMs: 10_000,
		now: () => clock,
		log: { log() {}, warn() {} },
		...overrides,
	});

	return {
		renewer,
		get renewals() {
			return renewals;
		},
		advance(ms: number) {
			clock += ms;
		},
		renewWith(fn: () => Promise<void>) {
			behaviour = fn;
		},
	};
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

test("a young session is left alone", async () => {
	const h = harness();
	h.renewer.markRenewed();
	h.advance(999);

	await h.renewer.ensureFresh();

	assert.equal(h.renewals, 0);
});

test("an aged session is renewed, after which it counts as young again", async () => {
	const h = harness();
	h.renewer.markRenewed();
	h.advance(1_000);

	await h.renewer.ensureFresh();
	assert.equal(h.renewals, 1);

	h.advance(500);
	await h.renewer.ensureFresh();
	assert.equal(h.renewals, 1);
});

/**
 * Two guilds can hit /play in the same second. They must not race two
 * Innertube.create() calls, and neither may stream on the stale session.
 */
test("concurrent callers share one renewal and wait for it", async () => {
	const h = harness();
	const pending = deferred();
	h.renewWith(() => pending.promise);
	h.renewer.markRenewed();
	h.advance(1_000);

	let settled = 0;
	const callers = [1, 2, 3].map(() => h.renewer.ensureFresh().then(() => { settled += 1; }));
	await new Promise((resolve) => setImmediate(resolve));

	assert.equal(h.renewals, 1);
	assert.equal(settled, 0, "callers must wait for the new session");

	pending.resolve();
	await Promise.all(callers);
	assert.equal(settled, 3);
});

/**
 * A retired player fails every track until it is replaced, so a refusal must
 * not wait for the next /play to notice.
 */
test("a refusal starts a renewal at once, without waiting for a caller", () => {
	const h = harness();
	h.renewer.markRenewed();

	h.renewer.invalidate("403 on first segment");

	assert.equal(h.renewals, 1);
});

/**
 * When YouTube is refusing this IP outright, the fresh session is refused too.
 * Renewing again on every track would only add traffic to an outage.
 */
test("refusals inside the cooldown do not hammer YouTube, but are not forgotten", async () => {
	const h = harness();
	h.renewer.markRenewed();

	h.renewer.invalidate("first 403");
	await h.renewer.ensureFresh();
	assert.equal(h.renewals, 1);

	h.renewer.invalidate("second 403");
	await h.renewer.ensureFresh();
	assert.equal(h.renewals, 1, "no second renewal inside the cooldown");

	h.advance(100);
	await h.renewer.ensureFresh();
	assert.equal(h.renewals, 2, "the refusal must still be acted on once the cooldown passes");
});

test("a failed renewal does not throw, and is retried after the cooldown", async () => {
	const h = harness();
	h.renewWith(async () => {
		throw new Error("getaddrinfo EAI_AGAIN www.youtube.com");
	});
	h.renewer.markRenewed();
	h.advance(1_000);

	await h.renewer.ensureFresh();
	assert.equal(h.renewals, 1);

	await h.renewer.ensureFresh();
	assert.equal(h.renewals, 1, "no retry inside the cooldown");

	h.advance(100);
	h.renewWith(async () => {});
	await h.renewer.ensureFresh();
	assert.equal(h.renewals, 2);

	h.advance(500);
	await h.renewer.ensureFresh();
	assert.equal(h.renewals, 2, "a successful renewal resets the age");
});

/**
 * Innertube.create() can hang on a bad network. The caller then streams on the
 * old session - which is usually still fine - rather than not at all.
 */
test("a caller stops waiting for a renewal that hangs", { timeout: 5_000 }, async () => {
	const h = harness({ waitTimeoutMs: 20 });
	const pending = deferred();
	h.renewWith(() => pending.promise);
	h.renewer.markRenewed();
	h.advance(1_000);

	await h.renewer.ensureFresh();
	await h.renewer.ensureFresh();

	assert.equal(h.renewals, 1, "the second caller joins the renewal already in flight");
	pending.resolve();
});

test("nothing is renewed before activation or after stop()", async () => {
	const h = harness();
	h.advance(5_000);
	h.renewer.invalidate("403");
	await h.renewer.ensureFresh();
	assert.equal(h.renewals, 0, "never activated");

	h.renewer.markRenewed();
	h.renewer.stop();
	h.advance(5_000);
	h.renewer.invalidate("403");
	await h.renewer.ensureFresh();
	assert.equal(h.renewals, 0, "deactivated");
});

test("stop() wins over a renewal that is already in flight", async () => {
	const h = harness();
	const pending = deferred();
	h.renewWith(() => pending.promise);
	h.renewer.markRenewed();
	h.renewer.invalidate("403");

	h.renewer.stop();
	pending.resolve();
	await h.renewer.ensureFresh();

	h.advance(5_000);
	await h.renewer.ensureFresh();
	assert.equal(h.renewals, 1);
});

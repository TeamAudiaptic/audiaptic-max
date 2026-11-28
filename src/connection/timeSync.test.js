// Run with `npm test` (Node's built-in test runner; no Max required).
const test = require("node:test");
const assert = require("node:assert/strict");
const vectors = require("./timeSync.vectors.json");
const {
	MAX_SAMPLES_PER_BURST,
	RESYNC_INTERVAL_MS,
	RETRY_INTERVAL_MS,
	CLOCK_CHECK_INTERVAL_MS,
	MAX_OFFSET_AGE_MS,
	computeSample,
	selectBestSample,
	isBurstComplete,
	shouldAccept,
	createTimeSync
} = require("./timeSync");

for (const vector of vectors.computeSample) {
	test(`computeSample: ${vector.name}`, () => {
		assert.deepEqual(computeSample(vector.t1, vector.serverTimestamp, vector.t4), vector.expected);
	});
}

for (const vector of vectors.selectBestSample) {
	test(`selectBestSample: ${vector.name}`, () => {
		assert.deepEqual(selectBestSample(vector.samples), vector.expected);
	});
}

for (const vector of vectors.isBurstComplete) {
	test(`isBurstComplete: ${vector.name}`, () => {
		assert.equal(isBurstComplete(vector.samples), vector.expected);
	});
}

for (const vector of vectors.shouldAccept) {
	test(`shouldAccept: ${vector.name}`, () => {
		assert.equal(shouldAccept(vector.current, vector.candidate, vector.now), vector.expected);
	});
}

/** Lets an in-flight burst finish; the simulated requests need no real time. */
async function settle() {
	for (let i = 0; i < 100; i += 1) {
		await Promise.resolve();
	}
}

/**
 * A simulated laptop and server. The monotonic clock starts at 0; the wall
 * clock and server clock are the monotonic clock plus wallBase and serverBase.
 * Each request takes `delays[i]` ms, split evenly, or fails if it is null.
 */
function createWorld({ wallStart = 1000000, serverAhead = 250, delays = [] } = {}) {
	const world = {
		monotonic: 0,
		wallBase: wallStart,
		serverBase: wallStart + serverAhead,
		delays: [...delays],
		defaultDelay: 20,
		requests: 0,
		timers: [],
		results: []
	};

	world.sync = createTimeSync({
		monotonicNow: () => world.monotonic,
		wallNow: () => world.monotonic + world.wallBase,
		fetchServerTime: async () => {
			world.requests += 1;
			const delay = world.delays.length > 0 ? world.delays.shift() : world.defaultDelay;
			if (delay === null) {
				throw new Error("request failed");
			}
			world.monotonic += delay / 2;
			const serverTimestamp = world.monotonic + world.serverBase;
			world.monotonic += delay / 2;
			return serverTimestamp;
		},
		onResult: result => world.results.push(result),
		setTimeout: (callback, delayMs) => {
			const timer = { callback, at: world.monotonic + delayMs };
			world.timers.push(timer);
			return timer;
		},
		clearTimeout: timer => {
			world.timers = world.timers.filter(candidate => candidate !== timer);
		}
	});

	/** Advances the clocks, firing due timers and letting bursts finish. */
	world.advance = async ms => {
		const end = world.monotonic + ms;
		for (;;) {
			const due = world.timers.filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
			if (due === undefined) {
				break;
			}
			world.timers = world.timers.filter(timer => timer !== due);
			world.monotonic = Math.max(world.monotonic, due.at);
			due.callback();
			await settle();
		}
		world.monotonic = Math.max(world.monotonic, end);
	};

	return world;
}

test("serverNow is the wall clock before the first sync", () => {
	const world = createWorld();
	assert.equal(world.sync.isSynced(), false);
	assert.equal(world.sync.serverNow(), world.monotonic + world.wallBase);
	assert.equal(world.sync.wallOffset(), 0);
	assert.deepEqual(world.sync.status(), { synced: false, trusted: false, wallOffset: 0, error: 0, age: 0 });
});

test("an unsteady burst sends six requests and keeps the lowest-delay sample", async () => {
	const world = createWorld({ delays: [4, 30, 12, 50, 18, 26] });
	const result = await world.sync.syncNow();

	assert.equal(world.requests, MAX_SAMPLES_PER_BURST);
	assert.equal(result.accepted, true);
	assert.equal(result.status.synced, true);
	assert.equal(result.status.error, 6);
	assert.equal(result.status.wallOffset, 250);
	assert.equal(world.sync.serverNow(), world.monotonic + world.serverBase);
});

test("a steady burst stops after three requests", async () => {
	const world = createWorld({ delays: [240, 47.4, 47.8, 10, 10, 10] });
	const result = await world.sync.syncNow();

	assert.equal(world.requests, 3);
	assert.equal(result.accepted, true);
	assert.ok(Math.abs(result.status.error - 23.7) < 1e-9);
});

test("a burst keeps going until a sample is close to the best", async () => {
	const world = createWorld({ delays: [240, 45.8, 50, 47, 10, 10] });
	await world.sync.syncNow();

	assert.equal(world.requests, 4);
	assert.ok(Math.abs(world.sync.status().error - 22.9) < 1e-9);
});

test("a wall-clock step does not move serverNow", async () => {
	const world = createWorld();
	await world.sync.syncNow();
	const before = world.sync.serverNow();

	world.wallBase += 7000;

	assert.equal(world.sync.serverNow(), before);
	assert.equal(world.sync.wallOffset(), 250 - 7000);
});

test("a burst with no usable sample reports a failure and keeps the offset", async () => {
	const world = createWorld();
	await world.sync.syncNow();
	const before = world.sync.status().error;

	world.delays = [null, null];
	const result = await world.sync.syncNow();

	assert.equal(result.accepted, false);
	assert.match(result.reason, /request failed/);
	// The first burst is steady (every request takes 20 ms), so it takes 3.
	assert.equal(world.requests, 3 + 2);
	assert.equal(world.sync.status().error, before);
});

test("a much worse burst is rejected without an error", async () => {
	const world = createWorld();
	await world.sync.syncNow();

	world.defaultDelay = 400;
	const result = await world.sync.syncNow();

	assert.equal(result.accepted, false);
	assert.equal(result.reason, null);
	assert.equal(result.status.error, 10);
});

test("concurrent syncNow calls share one burst", async () => {
	const world = createWorld();
	const [first, second] = await Promise.all([world.sync.syncNow(), world.sync.syncNow()]);

	assert.equal(first, second);
	assert.equal(world.requests, 3);
});

test("syncNow does not schedule anything unless started", async () => {
	const world = createWorld();
	await world.sync.syncNow();
	assert.equal(world.timers.length, 0);
});

test("start re-syncs every 60 s and stop ends it", async () => {
	const world = createWorld();
	await world.sync.start();
	assert.equal(world.results.length, 1);

	await world.advance(RESYNC_INTERVAL_MS + 1000);
	assert.equal(world.results.length, 2);

	world.sync.stop();
	assert.equal(world.timers.length, 0);
	await world.advance(RESYNC_INTERVAL_MS * 3);
	assert.equal(world.results.length, 2);
});

test("stop forgets the offset", async () => {
	const world = createWorld();
	await world.sync.start();
	world.sync.stop();

	assert.equal(world.sync.isSynced(), false);
	assert.equal(world.sync.serverNow(), world.monotonic + world.wallBase);

	// The next burst is accepted whatever its error: there is nothing to compare it with.
	world.defaultDelay = 400;
	const result = await world.sync.start();
	assert.equal(result.accepted, true);
	world.sync.stop();
});

test("shiftMs is how far serverNow jumped", async () => {
	const world = createWorld();
	const first = await world.sync.syncNow();
	// From the wall clock to the server clock.
	assert.equal(first.shiftMs, 250);

	const second = await world.sync.syncNow();
	assert.equal(second.accepted, true);
	assert.equal(second.shiftMs, 0);

	// The machine slept for 30 s: serverNow() was 30 s behind until this burst.
	world.wallBase += 30000;
	world.serverBase += 30000;
	const third = await world.sync.syncNow();
	assert.equal(third.shiftMs, 30000);

	world.defaultDelay = 400;
	const rejected = await world.sync.syncNow();
	assert.equal(rejected.accepted, false);
	assert.equal(rejected.shiftMs, 0);
});

test("a burst in flight when stop is called changes nothing", async () => {
	const world = createWorld();
	const pending = world.sync.start(); // its first request has been sent
	world.sync.stop();

	const result = await pending;
	assert.equal(result.accepted, false);
	assert.equal(result.reason, "Clock sync stopped");
	assert.equal(world.requests, 1); // it sent no more requests
	assert.equal(world.results.length, 0);
	assert.equal(world.sync.isSynced(), false);
});

test("start right after stop runs a fresh burst instead of the abandoned one", async () => {
	const world = createWorld();
	const abandoned = world.sync.start();
	world.sync.stop();
	const fresh = world.sync.start();

	const [abandonedResult, freshResult] = await Promise.all([abandoned, fresh]);
	assert.equal(freshResult.accepted, true);
	// Callers of the abandoned burst get the one that replaced it.
	assert.equal(abandonedResult, freshResult);
	assert.equal(world.requests, 1 + 3);
	assert.equal(world.results.length, 1);
	world.sync.stop();
});

test("a forced sync abandons the burst in flight and is accepted even if worse", async () => {
	const world = createWorld();
	await world.sync.syncNow();
	assert.equal(world.sync.status().error, 10);

	const shared = world.sync.syncNow(); // its first request has been sent
	world.defaultDelay = 400;
	const forced = world.sync.syncNow({ force: true });

	const [sharedResult, forcedResult] = await Promise.all([shared, forced]);
	assert.equal(forcedResult.accepted, true);
	assert.equal(forcedResult.status.error, 200);
	assert.equal(sharedResult, forcedResult);
	// The first burst (3), the abandoned one's single request, the forced burst (3).
	assert.equal(world.requests, 3 + 1 + 3);
	assert.equal(world.results.length, 2);
});

test("a forced sync that fails keeps forcing until a burst is accepted", async () => {
	const world = createWorld();
	await world.sync.syncNow();

	world.delays = [null, null];
	const failed = await world.sync.syncNow({ force: true });
	assert.equal(failed.accepted, false);

	world.defaultDelay = 400;
	const next = await world.sync.syncNow();
	assert.equal(next.accepted, true);
});

test("a failed burst retries after 10 s", async () => {
	const world = createWorld({ delays: [null, null] });
	await world.sync.start();
	assert.equal(world.results[0].accepted, false);

	await world.advance(RETRY_INTERVAL_MS + 100);
	assert.equal(world.results.length, 2);
	assert.equal(world.results[1].accepted, true);
	world.sync.stop();
});

test("a clock step forces a re-sync within one check interval", async () => {
	const world = createWorld();
	await world.sync.start();

	// The machine slept: the monotonic clock paused while the wall clock and
	// the server clock kept running, so the stored monotonicOffset is now wrong.
	world.wallBase += 30000;
	world.serverBase += 30000;
	// Make the next burst much worse; it must still be accepted.
	world.defaultDelay = 400;

	await world.advance(CLOCK_CHECK_INTERVAL_MS + 100);

	assert.equal(world.results.length, 2);
	assert.equal(world.results[1].accepted, true);
	assert.equal(world.sync.serverNow(), world.monotonic + world.serverBase);
	world.sync.stop();
});

test("trusted once synced, and not after stop", async () => {
	const world = createWorld();
	assert.equal(world.sync.isTrusted(), false);
	await world.sync.start();
	assert.equal(world.sync.isTrusted(), true);
	assert.equal(world.sync.status().trusted, true);
	world.sync.stop();
	assert.equal(world.sync.isTrusted(), false);
});

test("not trusted while a forced burst is pending, or after it fails", async () => {
	const world = createWorld();
	await world.sync.syncNow();

	const pending = world.sync.syncNow({ force: true });
	assert.equal(world.sync.isTrusted(), false);
	await pending;
	assert.equal(world.sync.isTrusted(), true);

	world.delays = [null, null];
	await world.sync.syncNow({ force: true });
	assert.equal(world.sync.isTrusted(), false);

	await world.sync.syncNow();
	assert.equal(world.sync.isTrusted(), true);
});

test("not trusted once the offset is too old", async () => {
	const world = createWorld();
	await world.sync.syncNow();

	world.monotonic += MAX_OFFSET_AGE_MS;
	assert.equal(world.sync.isTrusted(), true);
	world.monotonic += 1;
	assert.equal(world.sync.isTrusted(), false);
});

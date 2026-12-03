/**
 * Clock synchronization against the DAVHI server.
 *
 * The algorithm is specified in the Time Synchronization spike:
 * https://teamaudiaptic.github.io/audiaptic-docs/docs/spikes/time-sync
 *
 * This module has no dependencies and takes its clocks, timers, and server
 * request as arguments, so the same logic can be ported to the mobile client
 * and checked against the shared vectors in timeSync.vectors.json.
 *
 * Clocks:
 * - wall: Date.now(), epoch ms; the OS or user can change it.
 * - monotonic: performance.now(), ms since process start; never stepped.
 * - server: the DAVHI server's epoch ms.
 *
 * Offsets (server minus the named clock):
 * - monotonicOffset: stored per sync; serverNow() is built on it, so an OS
 *   clock change can't move server time.
 * - wallOffset: derived on demand; converts wall-clock epoch times.
 */

const MAX_SAMPLES_PER_BURST = 6;
const STABLE_DELAY_MS = 2;
const MAX_CONSECUTIVE_FAILURES = 2;
const RESYNC_INTERVAL_MS = 60000;
const RETRY_INTERVAL_MS = 10000;
const MAX_OFFSET_AGE_MS = 5 * 60000;
const ACCEPT_ERROR_FACTOR = 2;
const CLOCK_CHECK_INTERVAL_MS = 5000;
const CLOCK_STEP_THRESHOLD_MS = 5;

/**
 * Cristian's algorithm for one request.
 *
 * @param {number} t1 Monotonic clock just before the request was sent.
 * @param {number} serverTimestamp Server clock when it handled the request.
 * @param {number} t4 Monotonic clock when the response arrived.
 * @returns {{ monotonicOffset: number, delay: number, error: number }}
 */
function computeSample(t1, serverTimestamp, t4) {
	const delay = t4 - t1;
	return {
		monotonicOffset: serverTimestamp - (t1 + t4) / 2,
		delay,
		error: delay / 2
	};
}

/**
 * Picks the sample to keep from one burst: the first request is discarded as
 * connection warm-up, failed requests (null) are discarded, and the remaining
 * sample with the lowest delay wins.
 *
 * @param {Array<object | null>} samples Samples in the order they were taken.
 * @returns {object | null} The best sample, or null if none are usable.
 */
function selectBestSample(samples) {
	let best = null;
	for (const sample of samples.slice(1)) {
		if (sample !== null && (best === null || sample.delay < best.delay)) {
			best = sample;
		}
	}
	return best;
}

/**
 * Whether a burst can stop. It stops early once the network looks steady: the
 * latest sample's delay is within STABLE_DELAY_MS of the best earlier usable
 * sample, so more samples are unlikely to find a faster round trip. Otherwise
 * it stops at MAX_SAMPLES_PER_BURST. The warm-up sample never counts, so a
 * burst takes at least 3 requests.
 *
 * @param {Array<object | null>} samples Samples in the order they were taken.
 * @returns {boolean}
 */
function isBurstComplete(samples) {
	if (samples.length >= MAX_SAMPLES_PER_BURST) {
		return true;
	}
	const latest = samples[samples.length - 1];
	if (samples.length < 3 || latest === null || latest === undefined) {
		return false;
	}
	const earlier = selectBestSample(samples.slice(0, -1));
	return earlier !== null && Math.abs(latest.delay - earlier.delay) <= STABLE_DELAY_MS;
}

/**
 * Decides whether a new burst result replaces the current offset, so a burst
 * made under poor network conditions does not replace a good offset.
 *
 * @param {{ error: number, syncedAt: number } | null} current
 * @param {{ error: number }} candidate
 * @param {number} now Monotonic clock, like current.syncedAt.
 * @returns {boolean}
 */
function shouldAccept(current, candidate, now) {
	if (current === null) {
		return true;
	}
	if (candidate.error <= current.error * ACCEPT_ERROR_FACTOR) {
		return true;
	}
	return now - current.syncedAt > MAX_OFFSET_AGE_MS;
}

/**
 * Creates the controller that keeps an offset fresh.
 *
 * @param {object} options
 * @param {() => Promise<number>} options.fetchServerTime Resolves with the
 *   server's epoch milliseconds; rejects on failure or timeout.
 * @param {() => number} options.monotonicNow Monotonic milliseconds.
 * @param {() => number} options.wallNow Wall-clock epoch milliseconds.
 * @param {(result: object) => void} [options.onResult] Called after every
 *   burst with { accepted, reason, shiftMs, status }. shiftMs is how far
 *   serverNow() jumped when the burst replaced the offset (0 if it didn't).
 *   Not called for an abandoned burst (see syncNow and stop).
 * @param {Function} [options.setTimeout]
 * @param {Function} [options.clearTimeout]
 */
function createTimeSync(options) {
	const { fetchServerTime, monotonicNow, wallNow } = options;
	const onResult = options.onResult || (() => {});
	const startTimer = options.setTimeout || setTimeout;
	const cancelTimer = options.clearTimeout || clearTimeout;

	// { monotonicOffset, error, syncedAt (monotonic) }, or null until synced
	// and again after stop().
	let current = null;
	// Accept the next burst unconditionally; stays set until a burst is accepted.
	let forceNext = false;
	// Bumped by stop() and by a forced syncNow(). A burst that started under an
	// older generation was abandoned: it stops sampling, doesn't change the
	// offset, and doesn't report a result.
	let generation = 0;
	let running = false;
	let inFlight = null;
	let resyncTimer = null;
	let clockCheckTimer = null;
	let lastCheck = null;

	function isSynced() {
		return current !== null;
	}

	/**
	 * Whether serverNow() can be relied on for timing: synced, no forced burst
	 * pending (one is pending after a clock jump or sleep, until a burst is
	 * accepted), and the offset is no more than MAX_OFFSET_AGE_MS old (about
	 * 15 ms of drift at the worst rate).
	 */
	function isTrusted() {
		return current !== null && !forceNext && monotonicNow() - current.syncedAt <= MAX_OFFSET_AGE_MS;
	}

	/**
	 * Current time on the server's clock (epoch ms).
	 * - Offset already applied.
	 * - Wall clock until the first sync.
	 */
	function serverNow() {
		return current === null ? wallNow() : monotonicNow() + current.monotonicOffset;
	}

	/**
	 * Add to a wall-clock epoch time to get server time; 0 until synced.
	 * Derived each call so it follows wall-clock changes.
	 */
	function wallOffset() {
		return serverNow() - wallNow();
	}

	function status() {
		if (current === null) {
			return { synced: false, trusted: false, wallOffset: 0, error: 0, age: 0 };
		}
		return {
			synced: true,
			trusted: isTrusted(),
			wallOffset: wallOffset(),
			error: current.error,
			age: monotonicNow() - current.syncedAt
		};
	}

	async function takeSample() {
		const t1 = monotonicNow();
		const serverTimestamp = await fetchServerTime();
		const t4 = monotonicNow();
		return computeSample(t1, serverTimestamp, t4);
	}

	/** @returns {Promise<object | null>} The outcome, or null if the burst was abandoned. */
	async function burst(burstGeneration) {
		const samples = [];
		let consecutiveFailures = 0;
		let lastFailure = "no usable samples";

		while (
			burstGeneration === generation &&
			!isBurstComplete(samples) &&
			consecutiveFailures < MAX_CONSECUTIVE_FAILURES
		) {
			try {
				samples.push(await takeSample());
				consecutiveFailures = 0;
			} catch (error) {
				samples.push(null);
				consecutiveFailures += 1;
				lastFailure = error.message;
			}
		}

		if (burstGeneration !== generation) {
			return null;
		}

		const best = selectBestSample(samples);
		if (best === null) {
			return { accepted: false, reason: `Clock sync failed: ${lastFailure}`, shiftMs: 0 };
		}

		const now = monotonicNow();
		if (!forceNext && !shouldAccept(current, best, now)) {
			return { accepted: false, reason: null, shiftMs: 0 };
		}

		// What serverNow() was adding to the monotonic clock until now.
		const previousOffset = current === null ? wallNow() - now : current.monotonicOffset;
		current = { monotonicOffset: best.monotonicOffset, error: best.error, syncedAt: now };
		forceNext = false;
		return { accepted: true, reason: null, shiftMs: best.monotonicOffset - previousOffset };
	}

	function scheduleResync(delayMs) {
		cancelTimer(resyncTimer);
		resyncTimer = running ? startTimer(() => { syncNow(); }, delayMs) : null;
	}

	function runBurst() {
		cancelTimer(resyncTimer);
		resyncTimer = null;
		const burstGeneration = generation;
		const run = burst(burstGeneration)
			.catch(error => ({ accepted: false, reason: `Clock sync failed: ${error.message}`, shiftMs: 0 }))
			.then(outcome => {
				if (outcome === null || burstGeneration !== generation) {
					// Abandoned. Callers waiting on it get the burst that replaced
					// it, if any; after stop() there is none.
					return inFlight || { accepted: false, reason: "Clock sync stopped", shiftMs: 0, status: status() };
				}
				inFlight = null;
				scheduleResync(outcome.accepted ? RESYNC_INTERVAL_MS : RETRY_INTERVAL_MS);
				const result = { ...outcome, status: status() };
				onResult(result);
				return result;
			});
		inFlight = run;
		return run;
	}

	/**
	 * Runs one burst. Calls made while a burst is in flight share its result,
	 * unless `force` is set. Never rejects.
	 *
	 * @param {object} [options]
	 * @param {boolean} [options.force] Accept the result whatever its error,
	 *   and don't reuse a burst already in flight: its samples may predate
	 *   whatever prompted this call (sleep, a network change), so it is
	 *   abandoned and a new one is run.
	 * @returns {Promise<{ accepted: boolean, reason: string | null, shiftMs: number, status: object }>}
	 */
	function syncNow({ force = false } = {}) {
		if (inFlight !== null) {
			if (!force) {
				return inFlight;
			}
			generation += 1; // abandon it
		}
		if (force) {
			forceNext = true;
		}
		return runBurst();
	}

	/**
	 * The wall clock and the monotonic clock should advance together. If they
	 * do not, either the OS changed the wall clock or the machine slept and
	 * the monotonic clock paused; a forced burst runs.
	 */
	function checkClocks() {
		const check = { wall: wallNow(), monotonic: monotonicNow() };
		const previous = lastCheck;
		lastCheck = check;
		if (previous === null) {
			return;
		}

		const divergence = (check.wall - previous.wall) - (check.monotonic - previous.monotonic);
		if (Math.abs(divergence) > CLOCK_STEP_THRESHOLD_MS) {
			syncNow({ force: true });
		}
	}

	function scheduleClockCheck() {
		clockCheckTimer = startTimer(() => {
			if (!running) {
				return;
			}
			checkClocks();
			scheduleClockCheck();
		}, CLOCK_CHECK_INTERVAL_MS);
	}

	/** Runs a burst now and keeps the offset fresh until stop() is called. */
	function start() {
		if (!running) {
			running = true;
			lastCheck = null;
			checkClocks();
			scheduleClockCheck();
		}
		return syncNow();
	}

	/**
	 * Stops the timers, abandons any burst in flight, and forgets the offset:
	 * serverNow() is the wall clock again until the next sync. The offset isn't
	 * kept because it can't be trusted later; the machine may sleep meanwhile,
	 * and the monotonic clock pauses while it does.
	 */
	function stop() {
		generation += 1;
		inFlight = null;
		current = null;
		forceNext = false;
		running = false;
		cancelTimer(resyncTimer);
		cancelTimer(clockCheckTimer);
		resyncTimer = null;
		clockCheckTimer = null;
	}

	return { start, stop, syncNow, serverNow, wallOffset, isSynced, isTrusted, status };
}

module.exports = {
	MAX_SAMPLES_PER_BURST,
	STABLE_DELAY_MS,
	RESYNC_INTERVAL_MS,
	RETRY_INTERVAL_MS,
	MAX_OFFSET_AGE_MS,
	CLOCK_CHECK_INTERVAL_MS,
	CLOCK_STEP_THRESHOLD_MS,
	computeSample,
	selectBestSample,
	isBurstComplete,
	shouldAccept,
	createTimeSync
};

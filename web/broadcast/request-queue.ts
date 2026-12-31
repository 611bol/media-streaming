// One authenticated HTTP request at a time.
//
// When the Broadcast Page's sign-in is due to be renewed, the next request to
// arrive renews it, and the OIDC provider may take each refresh token only
// once. Two requests that arrive together would bring the same token, and the
// Interpreter would be signed out (ADR 0008). Every request while the page is
// running takes a turn here.

export interface RequestQueueOptions {
	// How long the turn in progress (a poll turn, or an earlier press) may hold
	// up a waiting Go Live or Stop press.
	unansweredMs: number;
	// Upper bound on a Go Live or Stop turn itself when no later press waits.
	pressTimeoutMs: number;
}

export class RequestQueue {
	readonly #unansweredMs: number;
	readonly #pressTimeoutMs: number;
	#lastTurn: Promise<unknown> = Promise.resolve();
	#turn: { giveUpAfter: (ms: number) => void } | null = null;
	#pressesWaiting = 0;

	constructor({ unansweredMs, pressTimeoutMs }: RequestQueueOptions) {
		this.#unansweredMs = unansweredMs;
		this.#pressTimeoutMs = pressTimeoutMs;
	}

	// A background turn (the status poll). With nobody waiting, it is never
	// aborted by the queue so a slow token renewal or Basic Auth prompt is not
	// cut short.
	enqueue<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
		return this.#run(request, false);
	}

	// A turn for Go Live or Stop. A person is waiting for it, so the turn in
	// progress (poll or earlier press) is given at most `unansweredMs` from when
	// it started, and this turn itself is capped at `pressTimeoutMs`.
	enqueuePress<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
		this.#turn?.giveUpAfter(this.#unansweredMs);
		this.#pressesWaiting += 1;
		return this.#run(request, true);
	}

	#run<T>(request: (signal: AbortSignal) => Promise<T>, isPress: boolean): Promise<T> {
		const turn = this.#lastTurn.then(async () => {
			if (isPress) this.#pressesWaiting -= 1;
			const controller = new AbortController();
			const started = Date.now();
			const timers: ReturnType<typeof setTimeout>[] = [];
			this.#turn = {
				// Counted from when the turn began.
				giveUpAfter: (ms) => {
					timers.push(setTimeout(() => controller.abort(), Math.max(0, started + ms - Date.now())));
				},
			};
			if (isPress) this.#turn.giveUpAfter(this.#pressTimeoutMs);
			if (this.#pressesWaiting > 0) this.#turn.giveUpAfter(this.#unansweredMs);
			try {
				return await request(controller.signal);
			} finally {
				for (const timer of timers) clearTimeout(timer);
				this.#turn = null;
			}
		});
		this.#lastTurn = turn.catch(() => {});
		return turn;
	}
}

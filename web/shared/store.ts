// The one shape both pages' controllers share: what a page knows, held
// outside React, and handed to React as an immutable snapshot.
//
// Why outside React: the timers, the polls, the media element's source, the
// WebRTC session and the level meter must outlive any one render. A
// re-render must never restart a retry timer or a playlist poll (ADR 0009),
// and keeping them in a plain object that React only reads makes that true by
// construction rather than by care with effect dependencies.
import { useSyncExternalStore } from "react";

export class Store<S extends object> {
	#state: S;
	#listeners = new Set<() => void>();

	constructor(initial: S) {
		this.#state = initial;
	}

	get state(): S {
		return this.#state;
	}

	// A new snapshot with `patch` applied, and every subscriber told.
	protected set(patch: Partial<S>): void {
		this.#state = { ...this.#state, ...patch };
		for (const listener of this.#listeners) listener();
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getSnapshot = (): S => this.#state;
}

export function useStore<S extends object>(store: Store<S>): S {
	return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

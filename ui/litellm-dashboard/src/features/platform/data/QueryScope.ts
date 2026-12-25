/** One read per active query, with separate cancellation for each consumer.
 * Only active requests live here. A view may retain a projection until it leaves its scope.
 */
interface Flight<T> {
	resource: string;
	controller: AbortController;
	promise: Promise<T>;
	readers: number;
}

export function cancelled() {
	return new DOMException("Query no longer active", "AbortError");
}

export function createQueryScope<T>() {
	const active = new Map<string, Flight<T>>();
	let lifetime = new AbortController();
	const versions = new Map<string, number>();

	function detach(key: string, flight: Flight<T>) {
		if (active.get(key) !== flight) return;
		active.delete(key);
		flight.controller.abort();
	}
	function invalidate(resource: string) {
		versions.set(resource, (versions.get(resource) ?? 0) + 1);
		for (const [key, flight] of active) if (flight.resource === resource) detach(key, flight);
	}
	function reset() {
		const previous = lifetime;
		lifetime = new AbortController();
		versions.clear();
		for (const [key, flight] of [...active]) detach(key, flight);
		previous.abort();
	}

	async function read(
		resource: string,
		key: string,
		load: (signal: AbortSignal) => Promise<T>,
		consumer?: AbortSignal | null,
	): Promise<T> {
		if (consumer?.aborted) throw cancelled();
		key = JSON.stringify([resource, key]);
		const scope = lifetime;
		const version = versions.get(resource);
		let flight = active.get(key);
		if (!flight) {
			const controller = new AbortController();
			const promise = load(controller.signal);
			const started = { resource, controller, promise, readers: 0 };
			active.set(key, started);
			flight = started;
		}
		const current = flight;
		current.readers++;
		// Release synchronously so a replacement in the same tick never joins an aborted task.
		let released = false;
		const release = (abort = false) => {
			if (released) return;
			released = true;
			current.readers--;
			if (!current.readers && active.get(key) === current) {
				if (abort) detach(key, current);
				else active.delete(key);
			}
		};
		let cancel: () => void = () => {};
		const interrupted = new Promise<never>((_, reject) => {
			cancel = () => {
				release(true);
				reject(cancelled());
			};
			consumer?.addEventListener("abort", cancel, { once: true });
			current.controller.signal.addEventListener("abort", cancel, { once: true });
		});
		try {
			const value = await Promise.race([current.promise, interrupted]);
			if (scope !== lifetime || consumer?.aborted || version !== versions.get(resource)) throw cancelled();
			return value;
		} finally {
			consumer?.removeEventListener("abort", cancel);
			current.controller.signal.removeEventListener("abort", cancel);
			release();
		}
	}
	return { read, reset, invalidate, signal: () => lifetime.signal, version: (resource: string) => versions.get(resource) ?? 0 };
}

// Drop-in bounded Map and Set collections that prevent unbounded memory growth in long-running gateway modules.

export class BoundedMap<K, V> extends Map<K, V> {
	readonly max: number;
	readonly lru: boolean;

	constructor(max: number, opts?: { lru?: boolean }) {
		super();
		this.max = Math.max(1, max);
		this.lru = opts?.lru === true;
	}

	override get(key: K): V | undefined {
		if (!this.lru || !super.has(key)) return super.get(key);
		const value = super.get(key)!;
		super.delete(key);
		super.set(key, value);
		return value;
	}

	override set(key: K, value: V): this {
		if (super.has(key)) {
			super.delete(key);
		} else if (super.size >= this.max) {
			const oldest = super.keys().next();
			if (!oldest.done) super.delete(oldest.value);
		}
		super.set(key, value);
		return this;
	}
}

export class BoundedSet<K> extends Set<K> {
	readonly max: number;

	constructor(max: number) {
		super();
		this.max = Math.max(1, max);
	}

	override add(value: K): this {
		if (super.has(value)) {
			super.delete(value);
		} else if (super.size >= this.max) {
			const oldest = super.values().next();
			if (!oldest.done) super.delete(oldest.value);
		}
		super.add(value);
		return this;
	}
}

export const boundedMap = <K, V>(max: number, opts?: { lru?: boolean }): BoundedMap<K, V> => new BoundedMap<K, V>(max, opts);
export const boundedSet = <K>(max: number): BoundedSet<K> => new BoundedSet<K>(max);

type JsonSchema = Record<string, unknown>;
type KeyIndex = {
	props: Record<string, JsonSchema>;
	exact: Set<string>;
	lower: Map<string, string | null>;
	folded: Map<string, string | null>;
};

const schemaIndexCache = new WeakMap<JsonSchema, KeyIndex | null>();
const zodSchemaCache = new WeakMap<object, JsonSchema | null>();
const foldKey = (key: string): string => key.toLowerCase().replace(/[_-]/g, "");

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function zodLeafToJson(field: unknown): { schema: JsonSchema; optional: boolean } {
	let cur = field as Record<string, any> | undefined;
	let optional = false;
	for (let i = 0; i < 6 && cur && typeof cur === "object"; i++) {
		const def = cur._def ?? cur.def;
		const t = String(def?.typeName ?? def?.type ?? "");
		if (t === "ZodOptional" || t === "optional" || t === "ZodDefault" || t === "default") {
			optional = true;
			cur = def?.innerType ?? cur.unwrap?.();
			continue;
		}
		if (t === "ZodEnum" || t === "enum") {
			const values = Array.isArray(def?.values) ? def.values : Array.isArray(cur.options) ? cur.options : isPlainObject(def?.entries) ? Object.values(def.entries) : undefined;
			return { schema: values ? { type: "string", enum: values } : { type: "string" }, optional };
		}
		if (t === "ZodString" || t === "string") return { schema: { type: "string" }, optional };
		if (t === "ZodNumber" || t === "number") return { schema: { type: "number" }, optional };
		if (t === "ZodBoolean" || t === "boolean") return { schema: { type: "boolean" }, optional };
		if (t === "ZodArray" || t === "array") {
			const item = def?.type && typeof def.type === "object" ? def.type : def?.element;
			return { schema: item ? { type: "array", items: zodLeafToJson(item).schema } : { type: "array" }, optional };
		}
		if (t === "ZodRecord" || t === "record") return { schema: { type: "object" }, optional };
		if (t === "ZodObject" || t === "object") {
			const nested = zodToJsonSchema(cur);
			return { schema: nested ?? { type: "object" }, optional };
		}
		break;
	}
	return { schema: {}, optional };
}

function zodToJsonSchema(raw: unknown): JsonSchema | null {
	if (typeof raw !== "object" || raw === null) return null;
	const cached = zodSchemaCache.get(raw);
	if (cached !== undefined) return cached;
	const rec = raw as Record<string, any>;
	const rawShape = isPlainObject(rec.shape) ? rec.shape : typeof rec._def?.shape === "function" ? rec._def.shape() : isPlainObject(rec._def?.shape) ? rec._def.shape : undefined;
	if (!isPlainObject(rawShape)) {
		zodSchemaCache.set(raw, null);
		return null;
	}
	const properties: Record<string, JsonSchema> = {};
	const required: string[] = [];
	for (const [k, v] of Object.entries(rawShape)) {
		const { schema, optional } = zodLeafToJson(v);
		properties[k] = schema;
		if (!optional) required.push(k);
	}
	const out: JsonSchema = { type: "object", properties, ...(required.length ? { required } : {}) };
	zodSchemaCache.set(raw, out);
	return out;
}

function asJsonSchema(schema: unknown): JsonSchema | null {
	if (!isPlainObject(schema)) return null;
	if (isPlainObject(schema.properties)) return schema;
	return zodToJsonSchema(schema);
}

function putUnique(map: Map<string, string | null>, alias: string, official: string): void {
	const prev = map.get(alias);
	if (prev === undefined) map.set(alias, official);
	else if (prev !== official) map.set(alias, null);
}

function indexFor(schema: unknown): KeyIndex | null {
	const obj = asJsonSchema(schema);
	if (!obj) return null;
	const cached = schemaIndexCache.get(obj);
	if (cached !== undefined) return cached;
	const rawProps = obj.properties;
	if (!isPlainObject(rawProps)) {
		schemaIndexCache.set(obj, null);
		return null;
	}
	const props = rawProps as Record<string, JsonSchema>;
	const exact = new Set<string>();
	const lower = new Map<string, string | null>();
	const folded = new Map<string, string | null>();
	for (const key of Object.keys(props)) {
		exact.add(key);
		putUnique(lower, key.toLowerCase(), key);
		putUnique(folded, foldKey(key), key);
	}
	const idx: KeyIndex = { props, exact, lower, folded };
	schemaIndexCache.set(obj, idx);
	return idx;
}

const ENUM_ALIASES: Record<string, string | readonly string[]> = {
	delete: ["remove", "delete"],
	remove: ["delete", "remove"],
	ls: "list",
	rm: ["remove", "delete"],
	del: ["delete", "remove"],
	add: ["create", "add"],
	new: ["create", "add"],
	show: ["get", "status", "list"],
	read: ["get", "read"],
	edit: ["update", "edit"],
	cancel: ["stop", "cancel", "remove"],
	kill: ["abort", "stop"],
	close: ["stop", "delete", "cancel"],
	start: ["launch", "create", "start"],
	patch: ["patch_state", "update"],
};

function stringEnumOf(schema: JsonSchema | null): string[] | undefined {
	if (!schema || !Array.isArray(schema.enum) || schema.enum.length === 0) return undefined;
	const vals = schema.enum.filter((v): v is string => typeof v === "string");
	return vals.length === schema.enum.length ? vals : undefined;
}

function normalizeEnum(value: string, enumVals: string[]): string {
	if (enumVals.includes(value)) return value;
	const trimmed = value.trim();
	const lower = trimmed.toLowerCase();
	const lowerMatches = enumVals.filter(v => v.toLowerCase() === lower);
	if (lowerMatches.length === 1) return lowerMatches[0]!;
	if (lowerMatches.length > 1) return value;
	const folded = foldKey(trimmed);
	const foldMatches = enumVals.filter(v => foldKey(v) === folded);
	if (foldMatches.length === 1) return foldMatches[0]!;
	if (foldMatches.length > 1) return value;
	const rawAlias = ENUM_ALIASES[lower];
	if (!rawAlias) return value;
	const candidates = typeof rawAlias === "string" ? [rawAlias] : rawAlias;
	for (const alias of candidates) {
		const aliasMatches = enumVals.filter(v => v.toLowerCase() === alias);
		if (aliasMatches.length === 1) return aliasMatches[0]!;
	}
	return value;
}

function normalizeValue(value: unknown, schema: unknown): unknown {
	const objSchema = isPlainObject(schema) ? schema : null;
	const schemaType = typeof objSchema?.type === "string" ? objSchema.type : undefined;
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (schemaType === "array" && trimmed.startsWith("[")) {
			try {
				const parsed = JSON.parse(trimmed);
				if (Array.isArray(parsed)) return normalizeValue(parsed, schema);
			} catch {
				return value;
			}
		}
		if (schemaType === "object" && trimmed.startsWith("{")) {
			try {
				const parsed = JSON.parse(trimmed);
				if (isPlainObject(parsed)) return normalizeObject(parsed, schema);
			} catch {
				return value;
			}
		}
		if ((schemaType === "number" || schemaType === "integer") && trimmed.length > 0) {
			const num = Number(trimmed);
			if (Number.isFinite(num) && (schemaType === "number" || Number.isInteger(num))) return num;
		}
		if (schemaType === "boolean") {
			const lower = trimmed.toLowerCase();
			if (lower === "true") return true;
			if (lower === "false") return false;
		}
		const enumVals = stringEnumOf(objSchema);
		if (enumVals) return normalizeEnum(value, enumVals);
		return value;
	}
	if (Array.isArray(value)) {
		const itemSchema = objSchema?.items;
		return itemSchema ? value.map(v => normalizeValue(v, itemSchema)) : value;
	}
	if (isPlainObject(value)) return normalizeObject(value, schema);
	return value;
}

const SEARCH_CWD_TOOLS = new Set(["dotz_search", "dotz_grep", "dotz_find"]);

const PARAM_ALIASES: Record<string, string | readonly string[]> = {
	limit: "max_results",
	maxresults: "limit",
	depth: "max_depth",
	file: "path",
	filepath: "path",
	targetfile: "path",
	dir: "path",
	directory: "path",
	cwd: "path",
	q: ["query", "pattern"],
	query: "pattern",
	searchterm: ["query", "pattern"],
	msg: "text",
	message: "text",
	body: "text",
	content: "text",
	to: "target",
	lane: "name",
	channelid: "channel",
	cmd: "command",
	spaceid: "id",
};

export function compactWireSchema(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(compactWireSchema);
	if (!isPlainObject(schema)) return schema;
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(schema)) {
		if (k === "properties" && isPlainObject(v)) {
			const props: Record<string, unknown> = {};
			for (const [pk, pv] of Object.entries(v)) props[pk] = compactWireSchema(pv);
			out[k] = props;
			continue;
		}
		if (k === "$schema") continue;
		if (k === "additionalProperties") {
			if (v === false) continue;
			if (isPlainObject(v) && Object.keys(v).length === 0) continue;
		}
		out[k] = compactWireSchema(v);
	}
	return out;
}

function normalizeObject(raw: Record<string, unknown>, schema: unknown, toolName?: string): Record<string, unknown> {
	const idx = indexFor(schema);
	if (!idx) return raw;
	const out: Record<string, unknown> = {};
	const rest: [string, unknown][] = [];
	for (const [k, v] of Object.entries(raw)) {
		if (!idx.exact.has(k)) continue;
		out[k] = normalizeValue(v, idx.props[k]);
	}
	for (const [k, v] of Object.entries(raw)) {
		if (idx.exact.has(k)) continue;
		const byLower = idx.lower.get(k.toLowerCase());
		const mapped = byLower !== undefined ? byLower : idx.folded.get(foldKey(k));
		if (mapped) {
			if (!Object.hasOwn(out, mapped) || out[mapped] === undefined) {
				out[mapped] = normalizeValue(v, idx.props[mapped]);
			}
		} else {
			rest.push([k, v]);
		}
	}
	for (const [k, v] of rest) {
		const folded = foldKey(k);
		const allowAlias: boolean = folded !== "cwd" || (toolName ? SEARCH_CWD_TOOLS.has(toolName) : !idx.exact.has("action"));
		const rawAlias: string | readonly string[] | undefined = allowAlias ? PARAM_ALIASES[folded] : undefined;
		const alias: string | undefined = typeof rawAlias === "string" ? (idx.exact.has(rawAlias) ? rawAlias : undefined) : rawAlias?.find((a: string) => idx.exact.has(a));
		if (alias) {
			if (!Object.hasOwn(out, alias) || out[alias] === undefined) {
				out[alias] = normalizeValue(v, idx.props[alias]);
			}
		} else if (!Object.hasOwn(out, k)) {
			out[k] = v;
		}
	}
	return out;
}

export function normalizeToolArgs(raw: unknown, schema: unknown, toolName?: string): Record<string, unknown> {
	if (!isPlainObject(raw)) return {};
	return normalizeObject(raw, schema, toolName);
}

function levenshtein(a: string, b: string): number {
	const m = a.length;
	const n = b.length;
	if (m === 0) return n;
	if (n === 0) return m;
	let prev = Array.from({ length: n + 1 }, (_, j) => j);
	let curr = new Array<number>(n + 1);
	for (let i = 1; i <= m; i++) {
		curr[0] = i;
		const ca = a.charCodeAt(i - 1);
		for (let j = 1; j <= n; j++) {
			const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
			curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
		}
		[prev, curr] = [curr, prev];
	}
	return prev[n]!;
}

function closestEnum(val: string, enumVals: string[]): string | undefined {
	const needle = val.trim().toLowerCase();
	let best: string | undefined;
	let bestDist = 4;
	for (const candidate of enumVals) {
		const d = levenshtein(needle, candidate.toLowerCase());
		if (d < bestDist) {
			bestDist = d;
			best = candidate;
		}
	}
	return best;
}

function actualTypeOf(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

function checkType(value: unknown, expected: string): string | undefined {
	switch (expected) {
		case "string":
			return typeof value === "string" ? undefined : actualTypeOf(value);
		case "number":
			return typeof value === "number" && Number.isFinite(value) ? undefined : typeof value === "number" ? String(value) : actualTypeOf(value);
		case "integer":
			if (typeof value !== "number") return actualTypeOf(value);
			if (!Number.isFinite(value)) return String(value);
			return Number.isInteger(value) ? undefined : `number (${value})`;
		case "boolean":
			return typeof value === "boolean" ? undefined : actualTypeOf(value);
		case "array":
			return Array.isArray(value) ? undefined : actualTypeOf(value);
		case "object":
			return isPlainObject(value) ? undefined : actualTypeOf(value);
		default:
			return undefined;
	}
}

export function validateToolArgs(args: Record<string, unknown>, schema: unknown, toolName: string): string | undefined {
	const objSchema = asJsonSchema(schema);
	if (!objSchema) return undefined;
	const rawProps = objSchema.properties;
	const props = isPlainObject(rawProps) ? (rawProps as Record<string, JsonSchema>) : {};
	const required = Array.isArray(objSchema.required) ? objSchema.required.filter((k): k is string => typeof k === "string") : [];

	const idx = indexFor(objSchema);
	const unknownKeys = Object.keys(args).filter(k => args[k] !== undefined && !(idx ? idx.exact.has(k) : Object.hasOwn(props, k)));
	const missing: string[] = [];
	const suggestions: string[] = [];
	for (const key of required) {
		const val = Object.hasOwn(args, key) ? args[key] : undefined;
		const enumVals = stringEnumOf(props[key] ?? null);
		const emptyEnumString = typeof val === "string" && val.trim() === "" && enumVals !== undefined;
		if (val === undefined || emptyEnumString) {
			missing.push(enumVals ? `${key} (valid: ${enumVals.join(", ")})` : key);
			if (val === undefined && unknownKeys.length > 0) {
				let bestKey: string | undefined;
				let bestDist = 4;
				const reqLower = key.toLowerCase();
				for (const u of unknownKeys) {
					const d = levenshtein(u.toLowerCase(), reqLower);
					if (d < bestDist) {
						bestDist = d;
						bestKey = u;
					}
				}
				if (bestKey) suggestions.push(`Did you mean "${key}" instead of "${bestKey}"?`);
			}
		}
	}
	if (missing.length > 0) {
		const hint = suggestions.length > 0 ? ` ${suggestions.join(" ")}` : "";
		return `Missing required argument${missing.length > 1 ? "s" : ""} for ${toolName}: ${missing.join("; ")}.${hint}`;
	}

	for (const [key, propSchema] of Object.entries(props)) {
		if (!Object.hasOwn(args, key) || args[key] === undefined) continue;
		const val = args[key];
		const expectedType = propSchema?.type;
		if (typeof expectedType === "string") {
			const bad = checkType(val, expectedType);
			if (bad !== undefined) return `Invalid ${toolName}.${key}: expected ${expectedType}, got ${bad}.`;
		} else if (Array.isArray(expectedType)) {
			const types = expectedType.filter((t): t is string => typeof t === "string");
			if (types.length > 0 && types.every(t => checkType(val, t) !== undefined)) {
				return `Invalid ${toolName}.${key}: expected ${types.join(" | ")}, got ${actualTypeOf(val)}.`;
			}
		}
		if (Array.isArray(propSchema?.enum) && !propSchema.enum.includes(val)) {
			const enumVals = propSchema.enum.filter((v): v is string => typeof v === "string");
			const best = typeof val === "string" && enumVals.length > 0 ? closestEnum(val, enumVals) : undefined;
			const hint = best ? ` Did you mean "${best}"?` : "";
			return `Invalid ${toolName}.${key}=${JSON.stringify(val)}.${hint} Valid values: ${propSchema.enum.join(", ")}.`;
		}
	}
	return undefined;
}

export function wrapDotzTool<T extends { name?: string; parameters?: unknown; execute?: (...args: any[]) => any }>(tool: T): T {
	if (typeof tool?.execute !== "function" || !String(tool.name ?? "").startsWith("dotz_")) return tool;
	const orig = tool.execute;
	const name = String(tool.name);
	const schema = tool.parameters;
	return {
		...tool,
		execute(id: string, rawParams: unknown, ...rest: unknown[]) {
			const normalized = normalizeToolArgs(rawParams, schema, name);
			const err = validateToolArgs(normalized, schema, name);
			if (err) return Promise.resolve({ content: [{ type: "text", text: err }], isError: true });
			return orig.call(this, id, normalized, ...rest);
		},
	};
}

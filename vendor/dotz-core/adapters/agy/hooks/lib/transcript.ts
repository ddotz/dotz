import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { askedScriptOf, promptScriptOf, type Script, scriptOf } from "../../../../harness/gate/report.ts";
import { extractSkillReads } from "./tool-map.ts";

const TRANSCRIPT_TAIL_CHUNK = 64 * 1024;

interface TranscriptStep {
	step_index?: number;
	source?: string;
	type?: string;
	content?: string;
	tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
	truncated_fields?: string[] | null;
}

export interface TranscriptSummary {
	turnKey: string;
	userScript: Script | undefined;
	lastReply: string | undefined;
	skillsRead: string[];
}

function stripSystemTags(raw: string): string {
	const userReq = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(raw)?.[1];
	const text = userReq ?? raw;
	return text
		.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
		.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
		.trim();
}

function parseJsonlLine(line: string): TranscriptStep | undefined {
	if (!line.trim()) return undefined;
	try {
		const parsed: unknown = JSON.parse(line);
		return typeof parsed === "object" && parsed !== null ? (parsed as TranscriptStep) : undefined;
	} catch {
		return undefined;
	}
}

export function readTranscriptTail(path: string | undefined): string {
	if (!path || !existsSync(path)) return "";
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size;
		if (size === 0) return "";
		let bytes = Math.min(size, TRANSCRIPT_TAIL_CHUNK);
		for (;;) {
			const start = size - bytes;
			const buf = Buffer.allocUnsafe(bytes);
			let offset = 0;
			while (offset < bytes) {
				const n = readSync(fd, buf, offset, bytes - offset, start + offset);
				if (n === 0) break;
				offset += n;
			}
			const text = buf.subarray(0, offset).toString("utf8");
			const trimmedEnd = text.replace(/[\r\n\s]+$/, "");
			if (trimmedEnd === "") {
				if (start === 0) return "";
				bytes = Math.min(size, bytes * 2);
				continue;
			}
			const nl = trimmedEnd.lastIndexOf("\n");
			if (nl >= 0) return trimmedEnd.slice(nl + 1);
			if (start === 0) return trimmedEnd;
			bytes = Math.min(size, bytes * 2);
		}
	} finally {
		closeSync(fd);
	}
}

function readTailChunk(fd: number, size: number, bytes: number): { lines: string[]; reachedStart: boolean } {
	const start = size - bytes;
	const buf = Buffer.allocUnsafe(bytes);
	let offset = 0;
	while (offset < bytes) {
		const n = readSync(fd, buf, offset, bytes - offset, start + offset);
		if (n === 0) break;
		offset += n;
	}
	let text = buf.subarray(0, offset).toString("utf8");
	if (start > 0) {
		const nl = text.indexOf("\n");
		if (nl < 0) return { lines: [], reachedStart: false };
		text = text.slice(nl + 1);
	}
	return { lines: text.split("\n").filter(Boolean), reachedStart: start === 0 };
}

function resolveFullStep(fullPath: string, step: TranscriptStep, idx: number, reachedStart: boolean): TranscriptStep | undefined {
	if (!existsSync(fullPath)) return undefined;
	if (step.step_index !== undefined) {
		const tailStep = parseJsonlLine(readTranscriptTail(fullPath));
		if (tailStep?.step_index === step.step_index) return tailStep;
		const fd = openSync(fullPath, "r");
		try {
			const size = fstatSync(fd).size;
			let bytes = Math.min(size, TRANSCRIPT_TAIL_CHUNK);
			while (size > 0) {
				const chunk = readTailChunk(fd, size, bytes);
				for (let i = chunk.lines.length - 1; i >= 0; i--) {
					const parsed = parseJsonlLine(chunk.lines[i]);
					if (parsed?.step_index === step.step_index) return parsed;
				}
				if (chunk.reachedStart) break;
				bytes = Math.min(size, bytes * 2);
			}
		} catch {
			return undefined;
		} finally {
			closeSync(fd);
		}
		return undefined;
	}
	if (!reachedStart) return undefined;
	try {
		const fullLines = readFileSync(fullPath, "utf8").split("\n").filter(Boolean);
		return fullLines[idx] ? parseJsonlLine(fullLines[idx]) : undefined;
	} catch {
		return undefined;
	}
}

export function readTranscriptSummary(
	transcriptPath: string | undefined,
	fallbackUserInput?: string,
	options?: { needUserScript?: boolean },
): TranscriptSummary {
	const empty: TranscriptSummary = {
		turnKey: "0",
		userScript: fallbackUserInput ? promptScriptOf(stripSystemTags(fallbackUserInput)) : undefined,
		lastReply: undefined,
		skillsRead: [],
	};
	if (!transcriptPath || !existsSync(transcriptPath)) return empty;

	const needUserScript = options?.needUserScript ?? true;
	const fullPath = join(dirname(transcriptPath), "transcript_full.jsonl");
	let fd: number;
	try {
		fd = openSync(transcriptPath, "r");
	} catch {
		return empty;
	}

	try {
		const size = fstatSync(fd).size;
		if (size === 0) return empty;
		let bytes = Math.min(size, TRANSCRIPT_TAIL_CHUNK);

		for (;;) {
			const { lines, reachedStart } = readTailChunk(fd, size, bytes);
			const steps: Array<{ idx: number; step: TranscriptStep }> = [];
			const skills = new Set<string>();
			let askedScript: Script | undefined;
			let userScript: Script | undefined;
			let firmScript: Script | undefined;
			let lastUserPos = -1;
			let turnKey = "0";

			for (let i = 0; i < lines.length; i++) {
				const step = parseJsonlLine(lines[i]);
				if (!step) continue;
				const pos = steps.length;
				steps.push({ idx: i, step });
				if (Array.isArray(step.tool_calls)) {
					for (const call of step.tool_calls) {
						if (typeof call.name === "string") {
							for (const s of extractSkillReads(call.name, call.args)) skills.add(s);
						}
					}
				}
				if (step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") {
					lastUserPos = pos;
					turnKey = String(step.step_index ?? i);
					if (needUserScript) {
						const full = Array.isArray(step.truncated_fields) && step.truncated_fields.includes("content") ? resolveFullStep(fullPath, step, i, reachedStart) ?? step : step;
						const prompt = stripSystemTags(full.content ?? "");
						if (prompt) {
							askedScript = askedScriptOf(prompt) ?? askedScript;
							userScript = promptScriptOf(prompt) ?? userScript;
							const written = scriptOf(prompt);
							if (written !== undefined && written !== "latin") firmScript = written;
						}
					}
				}
			}

			const hasEnoughUser = lastUserPos >= 0 && (!needUserScript || askedScript !== undefined || userScript !== undefined || firmScript !== undefined);
			if (!reachedStart && !hasEnoughUser) {
				bytes = Math.min(size, bytes * 2);
				continue;
			}

			let lastReply: string | undefined;
			for (let i = steps.length - 1; i >= 0; i--) {
				if (i <= lastUserPos) break;
				const { idx, step } = steps[i];
				if (step.type !== "PLANNER_RESPONSE") continue;
				const resolved = Array.isArray(step.truncated_fields) && step.truncated_fields.includes("content") ? resolveFullStep(fullPath, step, idx, reachedStart) ?? step : step;
				const text = (resolved.content ?? "").trim();
				if (text.length > 0) {
					lastReply = text;
					break;
				}
			}

			const resolvedScript = askedScript ?? (userScript === "latin" && firmScript !== undefined ? firmScript : userScript) ?? firmScript ?? empty.userScript;
			return { turnKey, userScript: resolvedScript, lastReply, skillsRead: [...skills] };
		}
	} catch {
		return empty;
	} finally {
		closeSync(fd);
	}
}

import { basename } from "node:path";
import { shellSegments, type ShellWord } from "../guard/shell.ts";

const READONLY_SHELL_DEPTH = 6;
const READONLY_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const READONLY_PREFIX = new Set(["!", "if", "then", "elif", "else"]);
const READONLY_REDIRECT = new Set(["<", "<<<", "<&"]);
const WRITE_REDIRECT = new Set([">", ">>", ">|", "&>", "&>>"]);
const PURE_READ_COMMANDS = new Set([
	"grep", "egrep", "fgrep", "ls", "cat", "head", "tail", "wc", "nl", "stat", "file", "tree", "diff", "cmp",
	"pwd", "which", "type", "basename", "dirname", "realpath", "readlink", "date", "uname", "ps", "printenv",
	"hostname", "whoami", "id", "echo", "printf", "uniq", "cut", "tr", "jq", "cd", "true", "false", "test",
	"[", "[[", "shasum", "sha256sum", "md5sum", "du", "df", "xxd", "od",
]);
const FIND_MUTATE = /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;
const GIT_SAFE_FLAGS = new Set(["--no-pager", "--no-optional-locks", "--paginate", "-p"]);
const GIT_READ_SUBS = new Set([
	"status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "blame", "cat-file",
	"describe", "rev-list", "symbolic-ref", "merge-base", "shortlog", "for-each-ref", "grep",
	"branch", "remote", "tag",
]);
const GIT_BAD_ARG = /^(?:--output(?:=|$)|-O|--open-files-in-pager(?:=|$)|--ext-diff$)/;
const GIT_BRANCH_MUTATE = /^(?:-[dDmMcC]|--delete|--move|--copy|--edit-description|--set-upstream-to|--unset-upstream)/;
const GIT_TAG_MUTATE = /^(?:-[asudfmF]|--annotate|--sign|--local-user|--delete|--force|--message|--file)/;

function hasUnsafeShellSyntax(command: string): boolean {
	let sq = false;
	let dq = false;
	let bt = false;
	let paren = 0;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (sq) {
			if (c === "'") sq = false;
			continue;
		}
		if (c === "\\") {
			i++;
			continue;
		}
		if (dq) {
			if (c === '"') dq = false;
			else if (c === "`") bt = !bt;
			else if (c === "$" && command[i + 1] === "(") {
				paren++;
				i++;
			} else if (c === ")" && paren > 0) paren--;
			continue;
		}
		if (c === "'") sq = true;
		else if (c === '"') dq = true;
		else if (c === "`") bt = !bt;
		else if (c === "#") {
			while (i < command.length && command[i] !== "\n") i++;
		} else if ((c === "<" || c === ">") && command[i + 1] === "(") return true;
		else if (c === "<" && command[i + 1] === "<" && command[i + 2] !== "<") return true;
		else if (c === "$" && command[i + 1] === "(") {
			paren++;
			i++;
		} else if (c === ")" && paren > 0) paren--;
	}
	return sq || dq || bt || paren !== 0;
}

const hasDynamicArg = (word: ShellWord): boolean => word.expands || (word.live && word.text.includes("$"));

function isSafeGitArgs(args: readonly ShellWord[]): boolean {
	if (args.some(hasDynamicArg)) return false;
	let at = 0;
	while (at < args.length && args[at].text.startsWith("-")) {
		const opt = args[at].text;
		if (opt === "-C") {
			at += 2;
			continue;
		}
		if (GIT_SAFE_FLAGS.has(opt)) {
			at++;
			continue;
		}
		return false;
	}
	const sub = args[at]?.text;
	if (!sub || !GIT_READ_SUBS.has(sub)) return false;
	const rest = args.slice(at + 1).map(w => w.text);
	if (rest.some(a => GIT_BAD_ARG.test(a))) return false;
	if (sub === "branch") {
		if (rest.some(a => GIT_BRANCH_MUTATE.test(a))) return false;
		const listing = rest.includes("--list") || rest.includes("-l");
		if (!listing && rest.some(a => !a.startsWith("-"))) return false;
	} else if (sub === "tag") {
		if (rest.some(a => GIT_TAG_MUTATE.test(a))) return false;
		const listing = rest.length === 0 || rest.includes("-l") || rest.includes("--list");
		if (!listing) return false;
	} else if (sub === "remote") {
		if (rest.length > 0 && !rest.every(a => a === "-v" || a === "--verbose") && rest[0] !== "get-url" && rest[0] !== "show") return false;
	}
	return true;
}

function isSafeReadProgram(name: string, args: readonly ShellWord[]): boolean {
	if (PURE_READ_COMMANDS.has(name)) return true;
	if (name === "rg") return !args.some(w => hasDynamicArg(w) || w.text === "--pre" || w.text.startsWith("--pre="));
	if (name === "fd") return !args.some(w => hasDynamicArg(w) || w.text === "-x" || w.text === "-X" || w.text === "--exec" || w.text.startsWith("--exec=") || w.text === "--exec-batch" || w.text.startsWith("--exec-batch=") || /^-[^-]*[xX]/.test(w.text));
	if (name === "sort") return !args.some(w => hasDynamicArg(w) || w.text === "-o" || w.text === "--output" || w.text.startsWith("--output=") || /^-[^-]*o/.test(w.text));
	if (name === "find") return !args.some(w => hasDynamicArg(w) || FIND_MUTATE.test(w.text));
	if (name === "git") return isSafeGitArgs(args);
	return false;
}

function isSafeRedirect(r: ShellWord): boolean {
	const op = r.operator ?? "";
	if (READONLY_REDIRECT.has(op)) return true;
	if (r.live || r.expands) return false;
	if (op === ">&") return /^\d+$/.test(r.text) || r.text === "-";
	return WRITE_REDIRECT.has(op) && r.text === "/dev/null";
}

export function isReadOnlyShell(command: string, depth = 0): boolean {
	if (depth > READONLY_SHELL_DEPTH) return false;
	const trimmed = command.trim();
	if (trimmed === "") return true;
	if (hasUnsafeShellSyntax(trimmed)) return false;
	const segments = shellSegments(trimmed);
	if (segments.length === 0) return false;
	for (const segment of segments) {
		for (const redirect of segment.redirects) {
			if (!isSafeRedirect(redirect)) return false;
			if (redirect.subs.some(sub => !isReadOnlyShell(sub, depth + 1))) return false;
		}
		for (const word of segment.words) {
			if (word.subs.some(sub => !isReadOnlyShell(sub, depth + 1))) return false;
		}
		let at = 0;
		while (at < segment.words.length) {
			const w = segment.words[at];
			if (!w.expands && (READONLY_ASSIGN.test(w.text) || (!w.live && READONLY_PREFIX.has(w.text)))) {
				at++;
				continue;
			}
			break;
		}
		if (at >= segment.words.length) continue;
		const head = segment.words[at];
		if (head.live || head.expands) return false;
		if (!isSafeReadProgram(basename(head.text), segment.words.slice(at + 1))) return false;
	}
	return true;
}

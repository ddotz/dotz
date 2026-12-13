import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { DATA_DIR, HOME } from "./config.ts";
import { json } from "./routes-util.ts";

type FlowDetectedObject = { name: string; bbox: [number, number, number, number] };

type FlowAssetMeta = {
	assetId: string; kind: "image" | "video"; version: number; parentAssetId?: string;
	prompt: string; koSummary?: string; editUrl: string; localPath: string;
	aspect?: string; resolution?: string; objects?: FlowDetectedObject[]; createdAt: string;
};

type FlowProjectMeta = {
	projectId: string;
	projectUrl: string;
	title: string;
	createdAt?: string;
	updatedAt?: string;
	assets: FlowAssetMeta[];
};

function resolveCanonicalPath(p: string): string | null {
	try {
		return realpathSync(p);
	} catch {
		return null;
	}
}

function isWithinDir(target: string, root: string): boolean {
	return target.startsWith(root + sep);
}

function parseFlowObjects(raw: unknown): FlowDetectedObject[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: FlowDetectedObject[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const rec = item as { name?: unknown; bbox?: unknown };
		if (typeof rec.name !== "string" || !rec.name.trim()) continue;
		if (!Array.isArray(rec.bbox) || rec.bbox.length !== 4) continue;
		const [x1, y1, x2, y2] = rec.bbox;
		if (
			typeof x1 !== "number" || !Number.isFinite(x1) ||
			typeof y1 !== "number" || !Number.isFinite(y1) ||
			typeof x2 !== "number" || !Number.isFinite(x2) ||
			typeof y2 !== "number" || !Number.isFinite(y2)
		) continue;
		out.push({ name: rec.name.trim(), bbox: [x1, y1, x2, y2] });
	}
	return out.length > 0 ? out : undefined;
}

function readFlowProjectMeta(filePath: string): FlowProjectMeta | null {
	if (!existsSync(filePath)) return null;
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<FlowProjectMeta>;
		if (!parsed || typeof parsed.projectId !== "string" || !Array.isArray(parsed.assets)) return null;
		return {
			projectId: parsed.projectId,
			projectUrl: typeof parsed.projectUrl === "string" ? parsed.projectUrl : "",
			title: typeof parsed.title === "string" ? parsed.title : parsed.projectId,
			createdAt: parsed.createdAt,
			updatedAt: parsed.updatedAt,
			assets: parsed.assets
				.filter((a): a is FlowAssetMeta => !!a && typeof a === "object" && typeof a.assetId === "string" && typeof a.localPath === "string")
				.map(a => {
					const objects = parseFlowObjects((a as { objects?: unknown }).objects);
					const { objects: _ignored, ...rest } = a;
					return objects ? { ...rest, objects } : rest;
				}),
		};
	} catch {
		return null;
	}
}

export function flowAssetRoute(url: URL, dataDir?: string): Response {
	const rawPath = (url.searchParams.get("path") ?? "").trim();
	if (!rawPath || rawPath.includes("\0")) return json({ ok: false, error: "path required" }, 400);
	if (rawPath.split(/[\\/]/).includes("..")) return json({ ok: false, error: "invalid path" }, 403);
	const expanded = rawPath.startsWith("~/") ? join(HOME, rawPath.slice(2)) : rawPath;
	if (!expanded.startsWith("/")) return json({ ok: false, error: "absolute path required" }, 400);
	const baseData = dataDir ?? DATA_DIR;
	const projectsDir = join(baseData, "flow", "projects");
	const canonicalProjects = resolveCanonicalPath(projectsDir);
	if (!canonicalProjects) return json({ ok: true, flow: false });
	const lexicallyUnderProjects = isWithinDir(expanded, projectsDir) || isWithinDir(expanded, canonicalProjects);
	const canonicalFile = resolveCanonicalPath(expanded);
	if (lexicallyUnderProjects) {
		if (!canonicalFile) return json({ ok: true, flow: false });
		if (!isWithinDir(canonicalFile, canonicalProjects)) return json({ ok: false, error: "forbidden" }, 403);
	} else if (!canonicalFile || !isWithinDir(canonicalFile, canonicalProjects)) {
		return json({ ok: true, flow: false });
	}
	try {
		if (!statSync(canonicalFile).isFile()) return json({ ok: true, flow: false });
	} catch {
		return json({ ok: true, flow: false });
	}
	const parts = relative(canonicalProjects, canonicalFile).split(sep).filter(Boolean);
	if (parts.length < 2) return json({ ok: true, flow: false });
	const folderId = parts[0]!;
	const projectRoot = resolveCanonicalPath(join(canonicalProjects, folderId));
	if (!projectRoot || !isWithinDir(projectRoot, canonicalProjects)) return json({ ok: false, error: "forbidden" }, 403);
	const metaFile = resolveCanonicalPath(join(projectRoot, "meta.json"));
	if (!metaFile || !isWithinDir(metaFile, projectRoot)) return json({ ok: true, flow: false });
	const project = readFlowProjectMeta(metaFile);
	if (!project) return json({ ok: true, flow: false });
	const targetName = basename(canonicalFile);
	const matched =
		project.assets.find(a => a.localPath === expanded || a.localPath === rawPath || resolveCanonicalPath(a.localPath) === canonicalFile) ??
		project.assets.find(a => basename(a.localPath) === targetName);
	if (!matched) return json({ ok: true, flow: false });
	return json({
		ok: true,
		flow: true,
		projectId: project.projectId || folderId,
		projectUrl: project.projectUrl,
		title: project.title,
		asset: matched,
		versions: project.assets,
	});
}

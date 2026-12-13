import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { DATA_DIR, HOME } from "./config.ts";
import { json } from "./routes-util.ts";

type FlowDetectedObject = { name: string; bbox: [number, number, number, number] };

type FlowDeliveredMeta = { pluginId: string; localPath: string; createdAt?: string };

type FlowAssetMeta = {
	assetId: string; kind: "image" | "video"; version: number; parentAssetId?: string;
	prompt: string; koSummary?: string; editUrl: string; localPath: string;
	originalPath?: string;
	aspect?: string; resolution?: string; objects?: FlowDetectedObject[];
	delivered?: FlowDeliveredMeta[]; createdAt: string;
};

type FlowProjectMeta = {
	projectId: string;
	projectUrl: string;
	title: string;
	createdAt?: string;
	updatedAt?: string;
	assets: FlowAssetMeta[];
};

function expandHomePath(p: string): string {
	return p.startsWith("~/") ? join(HOME, p.slice(2)) : p;
}

function resolveCanonicalPath(p: string): string | null {
	try {
		return realpathSync(p);
	} catch {
		return null;
	}
}

function isExistingFile(p: string): boolean {
	try {
		return statSync(p).isFile();
	} catch {
		return false;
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

function parseFlowDelivered(raw: unknown): FlowDeliveredMeta[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: FlowDeliveredMeta[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const rec = item as { pluginId?: unknown; localPath?: unknown; createdAt?: unknown };
		if (typeof rec.pluginId !== "string" || !rec.pluginId.trim()) continue;
		if (typeof rec.localPath !== "string" || !rec.localPath.trim()) continue;
		out.push({
			pluginId: rec.pluginId.trim(),
			localPath: rec.localPath.trim(),
			...(typeof rec.createdAt === "string" && rec.createdAt.trim() ? { createdAt: rec.createdAt.trim() } : {}),
		});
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
					const delivered = parseFlowDelivered((a as { delivered?: unknown }).delivered);
					const { objects: _ignoredObj, delivered: _ignoredDel, ...rest } = a;
					return {
						...rest,
						...(objects ? { objects } : {}),
						...(delivered ? { delivered } : {}),
					};
				}),
		};
	} catch {
		return null;
	}
}

function matchesAssetPath(candidatePath: string, rawPath: string, expanded: string, canonicalFile: string): boolean {
	if (candidatePath === expanded || candidatePath === rawPath) return true;
	const expCandidate = expandHomePath(candidatePath);
	if (expCandidate === expanded) return true;
	const canonicalCandidate = resolveCanonicalPath(expCandidate);
	return canonicalCandidate !== null && canonicalCandidate === canonicalFile;
}

function findMatchedAsset(
	assets: FlowAssetMeta[],
	rawPath: string,
	expanded: string,
	canonicalFile: string,
	targetName: string,
): { asset: FlowAssetMeta; matchedDelivered: boolean } | null {
	for (const asset of assets) {
		if (matchesAssetPath(asset.localPath, rawPath, expanded, canonicalFile)) {
			return { asset, matchedDelivered: false };
		}
		if (asset.delivered?.some(d => matchesAssetPath(d.localPath, rawPath, expanded, canonicalFile))) {
			return { asset, matchedDelivered: true };
		}
	}
	for (const asset of assets) {
		if (basename(asset.localPath) === targetName) {
			return { asset, matchedDelivered: false };
		}
		if (asset.delivered?.some(d => basename(d.localPath) === targetName)) {
			return { asset, matchedDelivered: true };
		}
	}
	return null;
}

function latestExistingDeliveredPath(asset: FlowAssetMeta): string | null {
	const list = asset.delivered;
	if (!list || list.length === 0) return null;
	for (let i = list.length - 1; i >= 0; i--) {
		const candidate = list[i]!.localPath;
		if (isExistingFile(expandHomePath(candidate))) return candidate;
	}
	return null;
}

function presentFlowAsset(asset: FlowAssetMeta, overrideDeliveredPath?: string): FlowAssetMeta {
	const deliveredPath = overrideDeliveredPath ?? latestExistingDeliveredPath(asset);
	if (!deliveredPath) return asset;
	return {
		...asset,
		localPath: deliveredPath,
		originalPath: asset.localPath,
	};
}

export function flowAssetRoute(url: URL, dataDir?: string): Response {
	const rawPath = (url.searchParams.get("path") ?? "").trim();
	if (!rawPath || rawPath.includes("\0")) return json({ ok: false, error: "path required" }, 400);
	if (rawPath.split(/[\\/]/).includes("..")) return json({ ok: false, error: "invalid path" }, 403);
	const expanded = expandHomePath(rawPath);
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
	if (!isExistingFile(canonicalFile)) return json({ ok: true, flow: false });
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
	const found = findMatchedAsset(project.assets, rawPath, expanded, canonicalFile, targetName);
	if (!found) return json({ ok: true, flow: false });
	const requestedDeliveredPath = found.matchedDelivered ? expanded : undefined;
	const versions = project.assets.map(a =>
		presentFlowAsset(a, a === found.asset ? requestedDeliveredPath : undefined),
	);
	const matchedIndex = project.assets.indexOf(found.asset);
	return json({
		ok: true,
		flow: true,
		projectId: project.projectId || folderId,
		projectUrl: project.projectUrl,
		title: project.title,
		asset: versions[matchedIndex]!,
		versions,
	});
}

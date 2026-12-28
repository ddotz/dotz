import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export type FlowDetectedObject = {
	name: string;
	bbox: [number, number, number, number];
};

export type FlowDeliveredVariant = {
	pluginId: string;
	localPath: string;
	meta?: Record<string, unknown>;
	createdAt: string;
};

export type FlowAsset = {
	assetId: string;
	kind: "image" | "video";
	version: number;
	historyIndex?: number;
	parentAssetId?: string;
	prompt: string;
	koSummary?: string;
	editUrl: string;
	localPath: string;
	aspect?: string;
	resolution?: string;
	objects?: FlowDetectedObject[];
	delivered?: FlowDeliveredVariant[];
	createdAt: string;
};

export type FlowProject = {
	projectId: string;
	projectUrl: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	assets: FlowAsset[];
};

function sanitizeSegment(raw: string): string {
	const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_");
	if (!cleaned) throw new Error("Invalid projectId");
	return cleaned;
}

export function writeAtomic(filePath: string, content: string): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, filePath);
}

export function loadJsonFile<T>(filePath: string): T | null {
	if (!existsSync(filePath)) return null;
	try {
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		/* corrupted or partially written metadata is treated as absent */
		return null;
	}
}

export function flowRoot(dataDir: string): string {
	return join(dataDir, "flow");
}

export function projectDir(dataDir: string, projectId: string): string {
	return join(flowRoot(dataDir), "projects", sanitizeSegment(projectId));
}

function metaPath(dataDir: string, projectId: string): string {
	return join(projectDir(dataDir, projectId), "meta.json");
}

export function getProject(dataDir: string, projectId: string): FlowProject | null {
	const data = loadJsonFile<FlowProject>(metaPath(dataDir, projectId));
	if (!data || typeof data.projectId !== "string" || !Array.isArray(data.assets)) return null;
	return data;
}

export function listProjects(dataDir: string): FlowProject[] {
	const projectsRoot = join(flowRoot(dataDir), "projects");
	if (!existsSync(projectsRoot)) return [];
	const results: FlowProject[] = [];
	for (const entry of readdirSync(projectsRoot, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const parsed = loadJsonFile<FlowProject>(join(projectsRoot, entry.name, "meta.json"));
		if (parsed && typeof parsed.projectId === "string" && Array.isArray(parsed.assets)) {
			results.push(parsed);
		}
	}
	return results.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

export function nextAssetPath(
	dataDir: string,
	projectId: string,
	kind: "image" | "video",
	version: number,
	extOverride?: string,
): string {
	const cleaned = extOverride?.replace(/^\./, "").toLowerCase();
	const ext = cleaned && /^[a-z0-9]{2,5}$/.test(cleaned) ? cleaned : kind === "video" ? "mp4" : "png";
	return join(projectDir(dataDir, projectId), `v${version}-${kind}.${ext}`);
}

export function deliveredAssetPath(
	dataDir: string,
	projectId: string,
	pluginId: string,
	sourcePath: string,
): string {
	return join(projectDir(dataDir, projectId), `${sanitizeSegment(pluginId)}-${basename(sourcePath)}`);
}

export function recordAsset(
	dataDir: string,
	project: { projectId: string; projectUrl: string; title?: string },
	asset: Omit<FlowAsset, "version" | "createdAt"> & { version?: number; createdAt?: string },
): FlowAsset {
	const now = asset.createdAt ?? new Date().toISOString();
	const existing = getProject(dataDir, project.projectId);
	const maxVersion = existing?.assets.reduce((m, item) => Math.max(m, item.version), 0) ?? 0;
	const version = asset.version ?? maxVersion + 1;
	const recorded: FlowAsset = {
		assetId: asset.assetId,
		kind: asset.kind,
		version,
		...(typeof asset.historyIndex === "number" && Number.isFinite(asset.historyIndex) && asset.historyIndex >= 0
			? { historyIndex: Math.floor(asset.historyIndex) }
			: {}),
		...(asset.parentAssetId ? { parentAssetId: asset.parentAssetId } : {}),
		prompt: asset.prompt,
		...(asset.koSummary ? { koSummary: asset.koSummary } : {}),
		editUrl: asset.editUrl,
		localPath: asset.localPath,
		...(asset.aspect ? { aspect: asset.aspect } : {}),
		...(asset.resolution ? { resolution: asset.resolution } : {}),
		...(asset.objects && asset.objects.length > 0 ? { objects: asset.objects } : {}),
		...(asset.delivered && asset.delivered.length > 0 ? { delivered: asset.delivered } : {}),
		createdAt: now,
	};
	const nextProject: FlowProject = {
		projectId: project.projectId,
		projectUrl: project.projectUrl || existing?.projectUrl || `https://flow.google.com/project/${project.projectId}`,
		title: project.title ?? existing?.title ?? project.projectId,
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
		assets: [...(existing?.assets ?? []), recorded],
	};
	writeAtomic(metaPath(dataDir, project.projectId), `${JSON.stringify(nextProject, null, 2)}\n`);
	return recorded;
}

export function resolveAssetHistoryIndex(
	project: Pick<FlowProject, "assets">,
	asset: Pick<FlowAsset, "assetId" | "version" | "historyIndex">,
): number {
	if (typeof asset.historyIndex === "number" && Number.isFinite(asset.historyIndex) && asset.historyIndex >= 0) {
		return Math.floor(asset.historyIndex);
	}
	const sameAsset = project.assets
		.map((item, order) => ({ item, order }))
		.filter(({ item }) => item.assetId === asset.assetId)
		.sort((a, b) => a.item.version - b.item.version || a.order - b.order);
	const idx = sameAsset.findIndex(({ item }) => item.version === asset.version);
	return idx >= 0 ? idx : 0;
}

export function nextAssetHistoryIndex(
	project: Pick<FlowProject, "assets"> | null | undefined,
	assetId: string,
	reportedHistoryIndex?: number,
): number {
	if (typeof reportedHistoryIndex === "number" && Number.isFinite(reportedHistoryIndex) && reportedHistoryIndex >= 0) {
		return Math.floor(reportedHistoryIndex);
	}
	const sameAsset = (project?.assets ?? []).filter(a => a.assetId === assetId);
	if (sameAsset.length === 0) return 0;
	const maxKnown = sameAsset.reduce(
		(max, item, idx) =>
			Math.max(
				max,
				typeof item.historyIndex === "number" && Number.isFinite(item.historyIndex) && item.historyIndex >= 0
					? Math.floor(item.historyIndex)
					: idx,
			),
		-1,
	);
	return Math.max(sameAsset.length, maxKnown + 1);
}

function findAssetIndex(assets: FlowAsset[], match: { version?: number; assetId?: string }): number {
	if (match.version !== undefined) {
		return assets.findIndex(
			a => a.version === match.version && (!match.assetId || a.assetId === match.assetId),
		);
	}
	if (match.assetId) {
		for (let i = assets.length - 1; i >= 0; i--) {
			if (assets[i]?.assetId === match.assetId) return i;
		}
		return -1;
	}
	return assets.length - 1;
}

export function recordDeliveredVariant(
	dataDir: string,
	projectId: string,
	match: { version?: number; assetId?: string },
	variant: FlowDeliveredVariant,
): FlowAsset | null {
	const existing = getProject(dataDir, projectId);
	if (!existing || existing.assets.length === 0) return null;
	const targetIndex = findAssetIndex(existing.assets, match);
	if (targetIndex < 0) return null;
	const current = existing.assets[targetIndex];
	if (!current) return null;
	const prev = current.delivered ?? [];
	const idx = prev.findIndex(item => item.pluginId === variant.pluginId);
	const nextDelivered = idx >= 0 ? prev.map((item, i) => (i === idx ? variant : item)) : [...prev, variant];
	const updated: FlowAsset = { ...current, delivered: nextDelivered };
	const nextAssets = existing.assets.map((a, i) => (i === targetIndex ? updated : a));
	writeAtomic(
		metaPath(dataDir, projectId),
		`${JSON.stringify({ ...existing, updatedAt: variant.createdAt, assets: nextAssets }, null, 2)}\n`,
	);
	return updated;
}

export function updateAssetObjects(
	dataDir: string,
	projectId: string,
	match: { version?: number; assetId?: string },
	objects: FlowDetectedObject[],
): FlowAsset | null {
	const existing = getProject(dataDir, projectId);
	if (!existing || existing.assets.length === 0) return null;

	const targetIndex = findAssetIndex(existing.assets, match);
	if (targetIndex < 0) return null;
	const current = existing.assets[targetIndex];
	if (!current) return null;

	const updatedAsset: FlowAsset = {
		...current,
		objects: objects.map(o => ({ name: o.name, bbox: [...o.bbox] as [number, number, number, number] })),
	};
	const nextAssets = existing.assets.map((a, idx) => (idx === targetIndex ? updatedAsset : a));
	const nextProject: FlowProject = {
		...existing,
		updatedAt: new Date().toISOString(),
		assets: nextAssets,
	};
	writeAtomic(metaPath(dataDir, projectId), `${JSON.stringify(nextProject, null, 2)}\n`);
	return updatedAsset;
}

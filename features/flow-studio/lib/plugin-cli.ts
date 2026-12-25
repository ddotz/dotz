import {
	boolFlag,
	parsePluginCreateFlags,
	resolveProjectAndAsset,
	runStandalonePostprocess,
	strFlag,
} from "./cli-support.ts";
import {
	configurePlugin,
	createLocalPlugin,
	getPlugin,
	installPluginArchive,
	listPlugins,
	removePlugin,
	runPostprocessPlugin,
	setPluginEnabled,
	type PostprocessPluginResult,
} from "./plugins.ts";
import {
	deliveredAssetPath,
	recordDeliveredVariant,
	type FlowAsset,
	type FlowDeliveredVariant,
} from "./store.ts";

function failPluginCli(message: string, asJson: boolean): never {
	if (asJson) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
	else console.error(message);
	process.exit(1);
}

export function handlePlugin(positionals: string[], flags: Record<string, string | boolean>, dataDir: string): void {
	const sub = positionals[0] ?? "list";
	const asJson = boolFlag(flags, "json");
	try {
		if (sub === "list") {
			const plugins = listPlugins(dataDir);
			if (asJson) return console.log(JSON.stringify({ ok: true, plugins }, null, 2));
			if (plugins.length === 0) return console.log("설치된 후처리 플러그인이 없습니다.");
			for (const p of plugins) {
				console.log(`${p.id} | ${p.name} v${p.version} | ${p.kinds.join(",")} | ${p.enabled ? "enabled" : "disabled"}`);
			}
			return;
		}
		if (sub === "create") {
			const plugin = createLocalPlugin(dataDir, parsePluginCreateFlags(flags));
			if (asJson) console.log(JSON.stringify({ ok: true, plugin }, null, 2));
			else console.log(`플러그인 생성 완료: ${plugin.id} (${plugin.name} v${plugin.version}) -> ${plugin.installDir}`);
			return;
		}
		if (sub === "install") {
			const archivePath = positionals[1] ?? strFlag(flags, "archive");
			if (!archivePath) failPluginCli("plugin install requires <archive-path>", asJson);
			const plugin = installPluginArchive(dataDir, archivePath);
			if (asJson) console.log(JSON.stringify({ ok: true, plugin }, null, 2));
			else console.log(`플러그인 설치 완료: ${plugin.id} (${plugin.name} v${plugin.version}) [${plugin.kinds.join(", ")}]`);
			return;
		}
		const id = positionals[1] ?? strFlag(flags, "id");
		if (!id) failPluginCli(`plugin ${sub} requires <id>`, asJson);
		if (sub === "enable" || sub === "disable") {
			const plugin = setPluginEnabled(dataDir, id, sub === "enable");
			if (asJson) console.log(JSON.stringify({ ok: true, plugin }, null, 2));
			else console.log(`플러그인 ${plugin.id}: ${plugin.enabled ? "활성화됨" : "비활성화됨"}`);
			return;
		}
		if (sub === "config") {
			const rawSet = strFlag(flags, "set");
			if (!rawSet) {
				const plugin = getPlugin(dataDir, id);
				if (!plugin) failPluginCli(`Plugin not found: ${id}`, asJson);
				console.log(JSON.stringify(asJson ? { ok: true, plugin } : (plugin.config ?? {}), null, 2));
				return;
			}
			const parsed = JSON.parse(rawSet) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				failPluginCli("plugin config --set must be a JSON object", asJson);
			}
			const plugin = configurePlugin(dataDir, id, parsed as Record<string, unknown>);
			console.log(JSON.stringify(asJson ? { ok: true, plugin } : (plugin.config ?? {}), null, 2));
			return;
		}
		if (sub === "remove") {
			if (!removePlugin(dataDir, id)) failPluginCli(`Plugin not found: ${id}`, asJson);
			if (asJson) console.log(JSON.stringify({ ok: true, removed: true, id }, null, 2));
			else console.log(`플러그인을 삭제했습니다: ${id}`);
			return;
		}
		failPluginCli(`Unknown plugin subcommand: ${sub} (expected create | install | list | enable | disable | config | remove)`, asJson);
	} catch (err) {
		failPluginCli(err instanceof Error ? err.message : String(err), asJson);
	}
}

export function handlePostprocess(flags: Record<string, string | boolean>, dataDir: string): void {
	const asJson = boolFlag(flags, "json");
	const fileFlag = strFlag(flags, "file");
	if (fileFlag) {
		const out = runStandalonePostprocess({ dataDir, filePath: fileFlag, pluginId: strFlag(flags, "plugin"), kind: strFlag(flags, "kind"), outputPath: strFlag(flags, "output") });
		if (!out.ok) {
			if (asJson) console.log(JSON.stringify(out, null, 2));
			else console.error(out.error);
			process.exit(1);
		}
		console.log(asJson ? JSON.stringify(out, null, 2) : `[file] ${out.deliveredPath}`);
		return;
	}
	const { project, asset } = resolveProjectAndAsset(
		dataDir,
		strFlag(flags, "project"),
		strFlag(flags, "asset"),
		strFlag(flags, "version"),
	);
	const pluginFlag = strFlag(flags, "plugin");
	const targets = pluginFlag
		? [getPlugin(dataDir, pluginFlag) ?? failPluginCli(`플러그인을 찾을 수 없습니다: ${pluginFlag}`, asJson)]
		: listPlugins(dataDir).filter(p => p.enabled && p.kinds.includes(asset.kind));
	if (targets.length === 0) {
		const message = "적용할 활성 후처리 플러그인이 없습니다.";
		if (asJson) {
			console.log(JSON.stringify({ ok: true, projectId: project.projectId, assetId: asset.assetId, version: asset.version, kind: asset.kind, results: [], message }, null, 2));
		} else {
			console.log(`${message} \`flow.ts plugin install <archive>\`로 로컬 플러그인을 설치하세요.`);
		}
		return;
	}
	const results: PostprocessPluginResult[] = [];
	let latestRecorded: FlowAsset | null = null;
	for (const plugin of targets) {
		const outputPath = deliveredAssetPath(dataDir, project.projectId, plugin.id, asset.localPath);
		const res = runPostprocessPlugin({
			dataDir,
			pluginId: plugin.id,
			sourcePath: asset.localPath,
			outputPath,
			kind: asset.kind,
			projectId: project.projectId,
			assetId: asset.assetId,
			version: asset.version,
			aspect: asset.aspect,
			resolution: asset.resolution,
			allowDisabled: Boolean(pluginFlag),
		});
		results.push(res);
		if (!res.ok) continue;
		const variant: FlowDeliveredVariant = {
			pluginId: plugin.id,
			localPath: res.localPath,
			...(res.meta ? { meta: res.meta } : {}),
			createdAt: new Date().toISOString(),
		};
		latestRecorded = recordDeliveredVariant(dataDir, project.projectId, { version: asset.version, assetId: asset.assetId }, variant);
		console.log(`[file] ${res.localPath}`);
	}
	const failures = results.filter((r): r is { ok: false; pluginId: string; error: string } => !r.ok);
	const summary = { ok: failures.length === 0, projectId: project.projectId, assetId: asset.assetId, version: asset.version, kind: asset.kind, results, ...(latestRecorded ? { asset: latestRecorded } : {}) };
	if (failures.length > 0) {
		if (asJson) console.log(JSON.stringify(summary, null, 2));
		else console.error(`후처리 플러그인 실행에 실패했습니다: ${failures.map(r => `${r.pluginId}: ${r.error}`).join("; ")}`);
		process.exit(1);
	}
	console.log(JSON.stringify(summary, null, 2));
}

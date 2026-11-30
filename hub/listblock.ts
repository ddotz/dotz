import { webUrl } from "./message-spec.ts";

// The 목록 block: a list the web shows as UI rows (web/js/02-answer-shapes.js specRowsHtml) - a round initial, title, subtitle,
// meta on the right, a count badge and the source a tap opens. Any list of things for the owner (rooms, files, mails, results) goes out as this block.
export type ListRow = { title: string; sub?: string; meta?: string; badge?: number | string; url?: string };

// " | " separates fields and a fence line ends the block, so both are neutralised inside a field.
const field = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").replaceAll(" | ", " / ").replaceAll("```", "'''").trim();

export function listBlock(title: string, rows: ListRow[]): string {
	const lines = rows.map(r => {
		const badge = r.badge === undefined || r.badge === 0 || r.badge === "0" ? "" : field(r.badge);
		const cells = [field(r.title) || "-", field(r.sub), field(r.meta), badge, r.url && webUrl(r.url) ? r.url : ""];
		while (cells.length > 1 && !cells[cells.length - 1]) cells.pop();
		return cells.join(" | ");
	});
	return ["```목록", ...(title.trim() ? [`# ${field(title)}`] : []), ...lines, "```"].join("\n");
}

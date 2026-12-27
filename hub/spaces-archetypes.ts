import { renderCompareSpace, renderPlannerSpace, renderTrackerSpace } from "./spaces-arch-core.ts";
import { renderDeckSpace } from "./spaces-arch-deck.ts";
import { renderDashboardSpace, renderResearchSpace } from "./spaces-arch-insights.ts";
import { renderReportSpace } from "./spaces-arch-report.ts";

export const SPACE_ARCHETYPES = ["tracker", "planner", "compare", "research", "dashboard", "report", "deck"] as const;
export type SpaceArchetype = (typeof SPACE_ARCHETYPES)[number];

export type ArchetypeMeta = {
	id: SpaceArchetype;
	label: string;
	description: string;
	sampleKeys: string[];
};

export const ARCHETYPE_CATALOG: readonly ArchetypeMeta[] = [
	{ id: "tracker", label: "체크리스트 · 트래커", description: "할 일, 진행 단계, 완료율을 칸반과 리스트로 관리해요", sampleKeys: ["items[{id,text,status,done,tag,due,note}]"] },
	{ id: "planner", label: "일정 · 플래너", description: "일자별 타임라인과 예산을 한눈에 관리해요", sampleKeys: ["days[{id,label,items[{id,time,title,place,cost,done}]}]", "budget"] },
	{ id: "compare", label: "후보 비교표", description: "가격, 점수, 장단점을 비교하고 최종 후보를 선택해요", sampleKeys: ["options[{id,name,price,score,pros,cons,note,picked}]", "criteria"] },
	{ id: "research", label: "리서치 · 노트", description: "조사 내용과 참고 링크를 태그와 고정 기능으로 정리해요", sampleKeys: ["notes[{id,title,summary,url,tags,pinned}]"] },
	{ id: "dashboard", label: "현황 · 대시보드", description: "핵심 지표 변화와 상태 항목을 실시간으로 확인해요", sampleKeys: ["metrics[{id,label,value,prev,unit,tone}]", "items[{id,title,detail,status,updatedAt}]"] },
	{ id: "report", label: "리포트 · 문서", description: "목차, 지표, 표, 차트를 갖춘 인쇄용 보고서를 정리해요", sampleKeys: ["summary", "metrics", "sections[{id,heading,body,callout,table,chart}]", "sources"] },
	{ id: "deck", label: "발표 · 슬라이드", description: "16:9 장표, 필름스트립, 발표자 노트로 프레젠테이션을 구성해요", sampleKeys: ["slides[{id,layout,title,subtitle,bullets,kpis,chart,notes}]", "theme"] },
];

const ARCHETYPE_SET = new Set<string>(SPACE_ARCHETYPES);

export function isSpaceArchetype(v: unknown): v is SpaceArchetype {
	return typeof v === "string" && ARCHETYPE_SET.has(v);
}

export function renderArchetypeSpace(
	archetype: SpaceArchetype,
	opts: { title: string; subtitle?: string; data?: Record<string, unknown> },
): { html: string; state: Record<string, unknown> } {
	if (archetype === "tracker") return renderTrackerSpace(opts.title, opts.subtitle, opts.data);
	if (archetype === "planner") return renderPlannerSpace(opts.title, opts.subtitle, opts.data);
	if (archetype === "compare") return renderCompareSpace(opts.title, opts.subtitle, opts.data);
	if (archetype === "research") return renderResearchSpace(opts.title, opts.subtitle, opts.data);
	if (archetype === "report") return renderReportSpace(opts.title, opts.subtitle, opts.data);
	if (archetype === "deck") return renderDeckSpace(opts.title, opts.subtitle, opts.data);
	return renderDashboardSpace(opts.title, opts.subtitle, opts.data);
}

export const buildArchetypeSpace = renderArchetypeSpace;
export { STUDIO_KIT_SPEC } from "./spaces-gen-kit.ts";

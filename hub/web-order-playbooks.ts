export type WebOrderKind = "booking" | "order" | "inquiry";

export type OrderPlaybook = {
	id: string;
	name: string;
	kind: "booking" | "order" | "both";
	verifiedAt: string;
	domains: readonly string[];
	keywords: readonly string[];
	loginHint: string;
	asideTips: readonly string[];
	requiredChecks: readonly string[];
	handoffBoundary: string;
	caveats: readonly string[];
};

const ORDER_PLAYBOOKS: readonly OrderPlaybook[] = [
	{
		id: "naver-booking",
		name: "네이버 예약",
		kind: "booking",
		verifiedAt: "2026-12-27",
		domains: ["booking.naver.com", "m.booking.naver.com", "map.naver.com"],
		keywords: ["네이버 예약", "식당", "병원", "미용실", "네일", "레저", "클리닉"],
		loginHint: "주인의 브라우저(Aside)에서 네이버 계정 로그인 상태를 먼저 확인하세요. 비로그인이면 주인에게 로그인 인계합니다.",
		asideTips: [
			"네이버 지도에서 업체 상세 페이지로 이동한 뒤 '예약' 탭을 열어 공식 예약 링크로 진입하세요.",
			"날짜·시간·인원·담당자/시술 옵션을 모두 선택한 뒤 예약자 정보 확인 화면에서 멈추세요.",
			"요청사항 입력란에 주인의 민감정보(주민번호, 카드번호 등)를 넣지 마세요.",
		],
		requiredChecks: [
			"업체명과 지점 위치",
			"방문 날짜·시간 및 인원",
			"선택한 메뉴/시술/옵션 및 예상 금액",
			"예약금(선결제) 여부와 취소·노쇼 수수료 규정",
		],
		handoffBoundary: "예약금이 없는 무료 예약은 주인 승인 후 확정 가능하지만, 네이버페이 예약금·본인인증이 필요하면 결제 직전 화면에서 반드시 주인에게 인계합니다.",
		caveats: [
			"당일 취소·노쇼 시 예약금 환불 불가 또는 위약금이 부과될 수 있습니다.",
			"인기 시간대는 화면 대기 중 매진될 수 있어 승인 요청 시 현재 잔여 좌석을 함께 안내하세요.",
		],
	},
	{
		id: "catchtable",
		name: "캐치테이블",
		kind: "booking",
		verifiedAt: "2026-12-27",
		domains: ["app.catchtable.co.kr", "catchtable.co.kr"],
		keywords: ["캐치테이블", "오마카세", "파인다이닝", "레스토랑", "웨이팅", "테이블 예약"],
		loginHint: "캐치테이블은 카카오·네이버·휴대폰 로그인 세션이 필요합니다. 로그인 화면이 뜨면 주인에게 인계하세요.",
		asideTips: [
			"매장 페이지에서 인원·날짜·식사 타임(런치/디너)·좌석 타입(카운터/룸/홀)을 정확히 선택하세요.",
			"코스 메뉴나 필수 주문 조건이 있으면 옵션과 1인당 가격을 캡처해 승인 카드에 반영하세요.",
			"예약금 결제 단계 직전 화면에서 작업을 중단하고 주인 승인을 요청하세요.",
		],
		requiredChecks: [
			"레스토랑명·지점 및 좌석 타입(카운터/룸/테이블)",
			"날짜·타임(런치/디너)·정확한 인원수",
			"코스 가격·인당 예약금 및 총 결제 예정액",
			"환불 가능 기한 및 노쇼 위약금 규정",
		],
		handoffBoundary: "캐치테이블 예약금 결제, 카드 등록, 휴대폰 본인인증 단계에서는 절대 진행하지 말고 주인에게 브라우저 탭을 인계합니다.",
		caveats: [
			"파인다이닝·오마카세는 2~7일 전부터 취소 수수료가 50~100% 발생할 수 있습니다.",
			"알레르기·못 먹는 식재료·콜키지 조건이 있다면 승인 전 주인 확인을 받으세요.",
		],
	},
	{
		id: "coupang",
		name: "쿠팡",
		kind: "order",
		verifiedAt: "2026-12-27",
		domains: ["coupang.com", "www.coupang.com", "m.coupang.com"],
		keywords: ["쿠팡", "로켓배송", "와우", "생필품"],
		loginHint: "주인의 브라우저 쿠팡 로그인 상태와 와우 멤버십 적용 여부를 확인하세요.",
		asideTips: [
			"상품 옵션(용량·개수·색상)과 배송 유형(로켓배송/로켓프레시/판매자배송)을 정확히 확인하세요.",
			"기존 장바구니 품목이 섞여 결제되지 않도록 '바로구매' 또는 선택 품목만 장바구니에 담으세요.",
			"주문/결제 화면의 최종 배송지·배송 예정일·최종 결제 금액을 확인한 뒤 결제 버튼 직전에서 멈추세요.",
		],
		requiredChecks: [
			"상품명·정확한 옵션(수량/용량/색상) 및 판매자",
			"상품 금액·배송비·할인 적용 후 총 결제 금액",
			"배송지 주소 요약 및 도착 예정일",
			"반품·교환 가능 기한 및 반품 배송비 규정",
		],
		handoffBoundary: "쿠팡은 원터치/쿠페이 즉시 결제가 발생하므로 주문/결제 화면의 '결제하기' 버튼은 절대 누르지 않고 주인에게 인계합니다.",
		caveats: [
			"기존 장바구니에 담긴 다른 상품이 함께 체크되어 합산 결제되지 않도록 주의하세요.",
			"로켓프레시·신선식품은 출고 후 단순 변심 취소·반품이 제한될 수 있습니다.",
		],
	},
	{
		id: "naver-shopping",
		name: "네이버 쇼핑·스마트스토어",
		kind: "order",
		verifiedAt: "2026-12-27",
		domains: ["shopping.naver.com", "smartstore.naver.com", "brand.naver.com"],
		keywords: ["네이버 쇼핑", "스마트스토어", "브랜드스토어", "네이버페이"],
		loginHint: "네이버 계정 로그인 및 네이버페이 배송지 상태를 Aside 브라우저에서 확인하세요.",
		asideTips: [
			"가격비교 목록에서는 배송비 포함 최저가와 공식 브랜드스토어 여부를 함께 확인하세요.",
			"스마트스토어 상세 페이지에서 필수 옵션·추가 구성품을 정확히 선택한 뒤 '구매하기' 전 또는 주문서 화면에서 멈추세요.",
			"쿠폰·네이버페이 포인트 자동 사용 여부를 주문서에서 확인해 승인 카드에 명시하세요.",
		],
		requiredChecks: [
			"스토어명·상품명·선택 옵션 및 수량",
			"상품가·배송비(도서산간 포함)·총 결제 예정 금액",
			"출고 예정일 및 수령 배송지 요약",
			"청약철회 기한 및 반품/교환 배송비 규정",
		],
		handoffBoundary: "네이버페이 결제 비밀번호 입력, 간편결제 승인, 카드/계좌 결제 버튼 클릭은 반드시 주인에게 인계합니다.",
		caveats: [
			"해외직구 상품은 개인통관고유부호가 필요하며 반품 비용이 높습니다.",
			"주문제작·예약판매 상품은 제작 착수 후 취소가 어려울 수 있습니다.",
		],
	},
	{
		id: "travel-stay",
		name: "숙소·여행 예약",
		kind: "booking",
		verifiedAt: "2026-12-27",
		domains: [
			"yanolja.com",
			"yeogi.com",
			"agoda.com",
			"booking.com",
			"hotels.com",
			"airbnb.co.kr",
			"airbnb.com",
		],
		keywords: ["숙소", "호텔", "펜션", "모텔", "야놀자", "여기어때", "아고다", "부킹닷컴", "에어비앤비"],
		loginHint: "숙박 플랫폼 로그인 상태와 보유 쿠폰·회원가 적용 여부를 브라우저에서 확인하세요.",
		asideTips: [
			"체크인·체크아웃 날짜와 성인/아동 인원수를 먼저 고정한 뒤 객실 요금을 비교하세요.",
			"세금·봉사료·청소비 포함 최종 결제 금액이 표시되는 예약 확인 직전 화면까지 이동하세요.",
			"무료 취소 가능 마감 시각(현지 시각 기준)과 환불 불가 옵션을 반드시 구분해 기록하세요.",
		],
		requiredChecks: [
			"숙소명·위치 및 객실 타입(조식 포함 여부)",
			"체크인·체크아웃 날짜 및 숙박 인원",
			"세금·수수료·청소비 포함 총 금액과 통화",
			"무료 취소 마감 기한 및 환불 불가 여부",
		],
		handoffBoundary: "숙박 예약 결제, 카드 보증 등록, 본인인증 단계에서는 절대 확정하지 않고 주인에게 브라우저를 인계합니다.",
		caveats: [
			"해외 OTA(아고다·부킹닷컴 등)는 표시 통화와 실제 청구 통화/DCC 환율 차이가 발생할 수 있습니다.",
			"특가·환불 불가 객실은 예약 직후에도 취소가 불가능하므로 규정 확인이 필수입니다.",
		],
	},
	{
		id: "transport",
		name: "열차·항공 예매",
		kind: "booking",
		verifiedAt: "2026-12-27",
		domains: [
			"etk.srail.kr",
			"srtplay.com",
			"flyasiana.com",
			"jejuair.net",
			"jinair.com",
			"twayair.com",
		],
		keywords: ["코레일", "KTX", "SRT", "기차", "열차", "항공", "비행기", "대한항공", "아시아나"],
		loginHint: "코레일/SRT/항공사 회원 로그인 상태와 탑승객 기본 정보 등록 여부를 확인하세요.",
		asideTips: [
			"출발지·도착지·편도/왕복·출발 시각·좌석 등급(일반실/특실/이코노미 등)을 정확히 선택하세요.",
			"항공권은 영문 성명 철자, 위탁 수하물 포함 여부, 유류할증료 포함 총액을 확인하세요.",
			"좌석 선택 및 운임 확인 화면에서 결제 직전 단계에 멈추어 주인 승인을 받으세요.",
		],
		requiredChecks: [
			"열차/항공편 번호, 출발·도착 역/공항 및 일시",
			"탑승 인원·좌석 등급 및 수하물 규정",
			"운임·유류할증료·세금 포함 총 결제 금액",
			"발권 후 취소·변경 수수료 및 출발 전 환불 기준",
		],
		handoffBoundary: "승차권/항공권 결제, 간편결제, 카드 인증, 여권·신분 정보 입력은 반드시 주인에게 인계합니다.",
		caveats: [
			"KTX/SRT는 예약 후 결제 기한(보통 10~20분) 내 미결제 시 자동 취소됩니다.",
			"저비용항공사 특가 운임은 위탁 수하물 미포함 및 높은 취소 수수료가 적용될 수 있습니다.",
		],
	},
	{
		id: "delivery-web",
		name: "배달 웹 주문",
		kind: "order",
		verifiedAt: "2026-12-27",
		domains: ["yogiyo.co.kr", "baemin.com", "coupangeats.com"],
		keywords: ["배달", "요기요", "배민", "배달의민족", "쿠팡이츠"],
		loginHint: "배달 웹/계정 로그인 상태와 현재 설정된 배달 주소가 맞는지 먼저 확인하세요.",
		asideTips: [
			"배달 주소가 주인의 실제 수령지와 일치하는지 최상단 주소 표시를 먼저 확인하세요.",
			"메뉴 필수 옵션(맵기·사이즈·사이드)·수량과 최소 주문 금액 충족 여부를 확인하세요.",
			"주문서 화면에서 배달팁·할인 쿠폰·예상 배달 시간을 확인한 뒤 결제 직전에서 멈추세요.",
		],
		requiredChecks: [
			"가게명과 배달 수령 주소 요약",
			"메뉴·필수 옵션·수량 및 요청사항",
			"음식 금액·배달팁·할인 포함 최종 결제 금액",
			"조리 시작 후 취소 불가 규정 및 예상 소요 시간",
		],
		handoffBoundary: "배달 주문 결제 버튼 클릭 및 간편결제 인증은 반드시 주인에게 인계합니다.",
		caveats: [
			"가게에서 주문을 접수해 조리가 시작되면 취소가 불가능합니다.",
			"일부 배달 플랫폼은 웹 주문 기능이 제한되어 모바일 앱으로만 결제가 가능할 수 있습니다.",
		],
	},
	{
		id: "generic-web",
		name: "일반 웹 예약·주문",
		kind: "both",
		verifiedAt: "2026-12-27",
		domains: [],
		keywords: [],
		loginHint: "주인의 브라우저(Aside) 로그인 세션을 그대로 활용하고, 로그인이나 본인인증이 필요하면 주인에게 인계하세요.",
		asideTips: [
			"공식 도메인과 HTTPS 연결 여부를 먼저 확인하세요.",
			"품목/일정·수량·옵션·최종 금액·취소 규정을 모두 수집해 승인 카드에 정리하세요.",
			"결제·본인인증·최종 확정 직전 화면에서 멈추고 주인의 결정을 기다리세요.",
		],
		requiredChecks: [
			"판매처/업체명과 공식 사이트 주소",
			"품목·일정·인원·옵션 세부 내용",
			"세금·수수료·배송비 포함 최종 금액",
			"취소·환불·변경 규정",
		],
		handoffBoundary: "금전 결제, 카드 정보 입력, 본인인증, 약관 최종 동의 및 제출이 필요한 경우 결제/제출 직전 화면에서 주인에게 인계합니다.",
		caveats: [
			"취소·환불 규정이 명확하지 않으면 승인 요청 시 미확인 사실을 분명히 표시하세요.",
			"개인정보·결제수단 입력란에는 민감정보를 자동 저장하거나 로그에 남기지 마세요.",
		],
	},
];

const GENERIC_PLAYBOOK = ORDER_PLAYBOOKS[ORDER_PLAYBOOKS.length - 1]!;

export function listOrderPlaybooks(): readonly OrderPlaybook[] {
	return ORDER_PLAYBOOKS;
}

export function getOrderPlaybook(id: string): OrderPlaybook | undefined {
	const needle = id.trim().toLowerCase();
	if (!needle) return undefined;
	return ORDER_PLAYBOOKS.find(pb => pb.id === needle);
}

function extractHostnames(raw: string): string[] {
	const hosts = new Set<string>();
	const addUrl = (candidate: string) => {
		try {
			const parsed = new URL(candidate);
			if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname) {
				hosts.add(parsed.hostname.toLowerCase());
			}
		} catch (err) {
			void err;
		}
	};
	if (/^https?:\/\//i.test(raw)) addUrl(raw);
	else if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:[/?#]|$)/i.test(raw)) addUrl(`https://${raw}`);
	for (const m of raw.matchAll(/https?:\/\/[^\s"'<>)]+/gi)) addUrl(m[0]);
	return [...hosts];
}

function kindTieBreaker(pb: OrderPlaybook, kind?: WebOrderKind): number {
	if (kind !== "booking" && kind !== "order") return 0;
	if (pb.kind === kind) return 2;
	if (pb.kind === "both") return 1;
	return 0;
}

function domainMatchesHost(host: string, domain: string): boolean {
	const d = domain.toLowerCase();
	const bareHost = host.replace(/^www\./, "");
	const bareDomain = d.replace(/^www\./, "");
	return host === d || host.endsWith(`.${d}`) || bareHost === bareDomain || bareHost.endsWith(`.${bareDomain}`);
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function keywordMatches(lower: string, compact: string, keyword: string): boolean {
	const kwLower = keyword.toLowerCase();
	if (/^[a-z0-9]+$/i.test(kwLower)) {
		return new RegExp(`(?<![a-z0-9])${escapeRegExp(kwLower)}(?![a-z0-9])`, "i").test(lower);
	}
	if (lower.includes(kwLower)) return true;
	const kwCompact = kwLower.replace(/\s+/g, "");
	return kwCompact.length >= 2 && compact.includes(kwCompact);
}

export function matchOrderPlaybook(queryOrUrl: string, kind?: WebOrderKind): OrderPlaybook {
	const raw = queryOrUrl.trim();
	if (!raw) return GENERIC_PLAYBOOK;

	const hosts = extractHostnames(raw);
	if (hosts.length > 0) {
		let best: { pb: OrderPlaybook; len: number; tie: number } | undefined;
		for (const pb of ORDER_PLAYBOOKS) {
			if (pb.id === GENERIC_PLAYBOOK.id) continue;
			for (const host of hosts) {
				for (const domain of pb.domains) {
					if (!domainMatchesHost(host, domain)) continue;
					const len = domain.length;
					const tie = kindTieBreaker(pb, kind);
					if (!best || len > best.len || (len === best.len && tie > best.tie)) {
						best = { pb, len, tie };
					}
				}
			}
		}
		if (best) return best.pb;
	}

	const lower = raw.toLowerCase();
	let bestDomainSub: { pb: OrderPlaybook; len: number; tie: number } | undefined;
	for (const pb of ORDER_PLAYBOOKS) {
		if (pb.id === GENERIC_PLAYBOOK.id) continue;
		for (const domain of pb.domains) {
			const d = domain.toLowerCase();
			if (!lower.includes(d)) continue;
			const tie = kindTieBreaker(pb, kind);
			if (!bestDomainSub || d.length > bestDomainSub.len || (d.length === bestDomainSub.len && tie > bestDomainSub.tie)) {
				bestDomainSub = { pb, len: d.length, tie };
			}
		}
	}
	if (bestDomainSub) return bestDomainSub.pb;

	const compact = lower.replace(/\s+/g, "");
	let bestKeyword: { pb: OrderPlaybook; count: number; maxLen: number; tie: number } | undefined;
	for (const pb of ORDER_PLAYBOOKS) {
		if (pb.id === GENERIC_PLAYBOOK.id) continue;
		let count = 0;
		let maxLen = 0;
		for (const kw of pb.keywords) {
			if (!keywordMatches(lower, compact, kw)) continue;
			count += 1;
			if (kw.length > maxLen) maxLen = kw.length;
		}
		if (count === 0) continue;
		const tie = kindTieBreaker(pb, kind);
		if (
			!bestKeyword ||
			count > bestKeyword.count ||
			(count === bestKeyword.count && tie > bestKeyword.tie) ||
			(count === bestKeyword.count && tie === bestKeyword.tie && maxLen > bestKeyword.maxLen)
		) {
			bestKeyword = { pb, count, maxLen, tie };
		}
	}
	if (bestKeyword) return bestKeyword.pb;

	return GENERIC_PLAYBOOK;
}

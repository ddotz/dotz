import { describe, expect, test } from "bun:test";
import {
	getOrderPlaybook,
	listOrderPlaybooks,
	matchOrderPlaybook,
	type OrderPlaybook,
	type WebOrderKind,
} from "./web-order-playbooks.ts";

describe("web-order-playbooks", () => {
	test("lists all 8 curated playbooks with complete metadata", () => {
		const playbooks: readonly OrderPlaybook[] = listOrderPlaybooks();
		const ids = playbooks.map(pb => pb.id);
		expect(ids).toEqual([
			"naver-booking",
			"catchtable",
			"coupang",
			"naver-shopping",
			"travel-stay",
			"transport",
			"delivery-web",
			"generic-web",
		]);
		for (const pb of playbooks) {
			expect(pb.name.length).toBeGreaterThan(0);
			expect(pb.loginHint.length).toBeGreaterThan(0);
			expect(pb.asideTips.length).toBeGreaterThan(0);
			expect(pb.requiredChecks.length).toBeGreaterThan(0);
			expect(pb.handoffBoundary.length).toBeGreaterThan(0);
			expect(pb.caveats.length).toBeGreaterThan(0);
		}
	});

	test("gets playbook by id case-insensitively and returns undefined for unknown id", () => {
		expect(getOrderPlaybook("catchtable")?.name).toBe("캐치테이블");
		expect(getOrderPlaybook("  COUPANG  ")?.id).toBe("coupang");
		expect(getOrderPlaybook("unknown-site")).toBeUndefined();
		expect(getOrderPlaybook("")).toBeUndefined();
	});

	test("matches exact and subdomain URLs to the right playbook", () => {
		const cases: [string, string][] = [
			["https://booking.naver.com/booking/6/bizes/12345", "naver-booking"],
			["https://m.booking.naver.com/booking/12/bizes/99", "naver-booking"],
			["https://map.naver.com/p/entry/place/123456", "naver-booking"],
			["https://app.catchtable.co.kr/ct/shop/sushi_a", "catchtable"],
			["https://catchtable.co.kr/shop/fine", "catchtable"],
			["https://www.coupang.com/vp/products/99999", "coupang"],
			["https://m.coupang.com/vm/products/111", "coupang"],
			["https://coupang.com/np/search?q=water", "coupang"],
			["https://shopping.naver.com/home", "naver-shopping"],
			["https://smartstore.naver.com/example/products/1", "naver-shopping"],
			["https://brand.naver.com/brandname/products/2", "naver-shopping"],
			["https://www.yanolja.com/hotel/123", "travel-stay"],
			["https://www.yeogi.com/domestic-accommodations/55", "travel-stay"],
			["https://www.agoda.com/ko-kr/hotel", "travel-stay"],
			["https://www.booking.com/hotel/kr/seoul.html", "travel-stay"],
			["https://kr.hotels.com/ho123", "travel-stay"],
			["https://www.airbnb.co.kr/rooms/12345", "travel-stay"],
			["https://www.airbnb.com/rooms/67890", "travel-stay"],
			["https://etk.srail.kr/main.do", "transport"],
			["https://www.srtplay.com/ticket", "transport"],
			["https://flyasiana.com/C/KR/KO/index", "transport"],
			["https://www.jejuair.net/ko/main/base/index.do", "transport"],
			["https://www.jinair.com/booking/index", "transport"],
			["https://www.twayair.com/app/main", "transport"],
			["https://www.yogiyo.co.kr/mobile/#/", "delivery-web"],
			["https://www.baemin.com/", "delivery-web"],
			["https://www.coupangeats.com/", "delivery-web"],
		];
		for (const [url, expectedId] of cases) {
			expect(matchOrderPlaybook(url).id).toBe(expectedId);
		}
	});

	test("matches bare domain, embedded URL, and domain substring before keywords", () => {
		expect(matchOrderPlaybook("smartstore.naver.com/shop/123").id).toBe("naver-shopping");
		expect(matchOrderPlaybook("식당 예약인데 링크는 https://www.coupang.com/vp/products/1 임").id).toBe("coupang");
		expect(matchOrderPlaybook("요기요 말고 etk.srail.kr 에서 예매").id).toBe("transport");
	});

	test("matches Korean and ASCII keywords including collapsed spaces and respects word boundaries", () => {
		expect(matchOrderPlaybook("이번주 토요일 오마카세 예약해줘").id).toBe("catchtable");
		expect(matchOrderPlaybook("로켓배송으로 생필품 주문").id).toBe("coupang");
		expect(matchOrderPlaybook("네이버예약으로 피부과 클리닉 잡아줘").id).toBe("naver-booking");
		expect(matchOrderPlaybook("네이버쇼핑 스마트스토어에서 주문").id).toBe("naver-shopping");
		expect(matchOrderPlaybook("야놀자 부산 호텔 숙소 예약").id).toBe("travel-stay");
		expect(matchOrderPlaybook("서울에서 부산 KTX 열차 예매").id).toBe("transport");
		expect(matchOrderPlaybook("SRT 기차표 예매").id).toBe("transport");
		expect(matchOrderPlaybook("배민 배달 주문해줘").id).toBe("delivery-web");
		expect(matchOrderPlaybook("assert statement check").id).toBe("generic-web");
	});

	test("uses kind as a tie-breaker when keyword scores tie", () => {
		const bookingKind: WebOrderKind = "booking";
		const orderKind: WebOrderKind = "order";
		expect(matchOrderPlaybook("식당 배달", bookingKind).id).toBe("naver-booking");
		expect(matchOrderPlaybook("식당 배달", orderKind).id).toBe("delivery-web");
		expect(matchOrderPlaybook("호텔 쿠팡", bookingKind).id).toBe("travel-stay");
		expect(matchOrderPlaybook("호텔 쿠팡", orderKind).id).toBe("coupang");
	});

	test("falls back to generic-web for empty or unrecognized queries", () => {
		expect(matchOrderPlaybook("").id).toBe("generic-web");
		expect(matchOrderPlaybook("   ").id).toBe("generic-web");
		expect(matchOrderPlaybook("https://example.org/custom-shop").id).toBe("generic-web");
		expect(matchOrderPlaybook("동네 꽃집 문의", "inquiry").id).toBe("generic-web");
	});
});

import { afterAll, describe, expect, test } from "bun:test";
import { fakeHub, idleState, json, on } from "./test-web.ts";

let releaseFleet: (() => void) | null = null;
let fleetCalls = 0;
let holdFleet = false;
let fleetArrived = Promise.withResolvers<void>();

const FLEET = [
	{ name: "mac-a", self: true, online: true, state: "idle" },
	{ name: "mac-b", self: false, online: true, state: "idle" },
];

const hub = fakeHub({
	state: () => idleState(),
	api: (req, url) => {
		if (url.pathname === "/api/history") return json({ target: url.searchParams.get("target"), events: [] });
		if (url.pathname === "/api/activity") return json({ items: [], more: false, history: false });
		if (url.pathname === "/api/peers") return json({ peers: [] });
		if (url.pathname === "/api/fleet") {
			fleetCalls++;
			fleetArrived.resolve();
			if (!holdFleet) return json(FLEET);
			return new Promise<Response>(resolve => {
				releaseFleet = () => resolve(json(FLEET));
			});
		}
	},
});

const view = await hub.view({ width: 390, height: 844 });
afterAll(() => {
	releaseFleet?.();
	hub.stop();
});
const { waitFor, ev, run } = on(view);

describe("async composer chip menus do not steal focus from the text input", () => {
	test("a slow /api/fleet response cancels opening the computer menu once the user focuses #text", async () => {
		await view.navigate(`${hub.origin}/#chat/main`);
		await waitFor(`typeof cpcMenu === "function" && document.querySelector("#c-pc") && document.querySelector("#text")`);
		holdFleet = true;
		fleetArrived = Promise.withResolvers<void>();
		await run(`PR.fleet = null; PR.list = []; document.querySelector("#c-pc").hidden = false;`);
		await run(`document.querySelector("#c-pc").click()`);
		await fleetArrived.promise;
		await run(`document.querySelector("#text").focus()`);
		expect(await ev<string>(`document.activeElement && document.activeElement.id`)).toBe("text");
		releaseFleet?.();
		releaseFleet = null;
		await waitFor(`Array.isArray(PR.fleet) && PR.fleet.length === 2`);
		expect(await ev<boolean>(`Boolean(document.querySelector(".menu"))`)).toBe(false);
		expect(await ev<string>(`document.activeElement && document.activeElement.id`)).toBe("text");
	});

	test("once peers are cached, clicking #c-pc opens the menu immediately without waiting for /api/fleet", async () => {
		const before = fleetCalls;
		fleetArrived = Promise.withResolvers<void>();
		await run(`document.querySelector("#c-pc").click()`);
		await waitFor(`Boolean(document.querySelector(".menu"))`);
		expect(await ev<number>(`document.querySelectorAll(".menu .mi").length`)).toBe(2);
		await fleetArrived.promise;
		expect(fleetCalls).toBeGreaterThanOrEqual(before + 1);
		releaseFleet?.();
		releaseFleet = null;
		await run(`closeMenu(false, true)`);
	});
});

import { expect, spyOn, test } from "bun:test";
import { agentLimits, limitsNow, memoryPressureFreeFraction, overloaded, readMachine, refreshMachine, reserveGb, sampleMachine, setMachineProbe, swapUsedBytes, vmStatAvailableBytes, waitText } from "./limits.ts";

const mac = { totalGb: 48, availableGb: 24.8, cpus: 12 };
const none = { lanes: 0, workers: 0 };

test("the reserve is 15% of RAM or 2 GB, whichever is larger (the same one conversation sessions keep)", () => {
	expect(reserveGb(48)).toBeCloseTo(7.2);
	expect(reserveGb(16)).toBeCloseTo(2.4);
	expect(reserveGb(8)).toBe(2);
	expect(reserveGb(128)).toBeCloseTo(19.2);
});

test("48 GB / 12 cores with 24.8 GB reclaimable: 4 lanes, 2 workers each (the former fixed defaults)", () => {
	const l = agentLimits(mac, none);
	expect(l).toMatchObject({ lanes: 4, workers: 2, spare: 12 });
	expect(l.reserveGb).toBeCloseTo(7.2);
	expect(l.reason).toBeUndefined();
});

test("less memory shrinks both numbers, more grows them", () => {
	expect(agentLimits({ ...mac, availableGb: 11.2 }, none)).toMatchObject({ lanes: 1, workers: 3, spare: 4 });
	expect(agentLimits({ totalGb: 48, availableGb: 30, cpus: 24 }, none)).toMatchObject({ lanes: 7, workers: 2, spare: 22 });
	expect(agentLimits({ totalGb: 128, availableGb: 100, cpus: 16 }, none)).toMatchObject({ lanes: 5, workers: 2, spare: 16 });
});

test("running agents are already out of the available memory: only the spare is added to the running lanes", () => {
	const l = agentLimits({ ...mac, availableGb: 18 }, { lanes: 3, workers: 3 });
	expect(l.spare).toBe(6);
	expect(l.lanes).toBe(5);
	expect(l.reason).toBeUndefined();
});

test("a launch waits, with its reason, when memory is short", () => {
	const l = agentLimits({ ...mac, availableGb: 7.7 }, { lanes: 2, workers: 0 });
	expect(l).toMatchObject({ lanes: 2, spare: 0, reason: "memory" });
	expect(waitText("memory")).toBe("메모리 여유가 없어 대기 중");
});

test("a short machine still runs one lane when nothing else runs, so work cannot starve", () => {
	const alone = agentLimits({ ...mac, availableGb: 3 }, none);
	expect(alone).toMatchObject({ lanes: 1, workers: 1 });
	expect(alone.reason).toBeUndefined();
	expect(agentLimits({ ...mac, availableGb: 3 }, { lanes: 1, workers: 0 })).toMatchObject({ lanes: 1, reason: "memory" });
});

test("cpu count bounds the agents when memory is plentiful", () => {
	const l = agentLimits({ totalGb: 64, availableGb: 60, cpus: 4 }, { lanes: 2, workers: 1 });
	expect(l).toMatchObject({ spare: 1, lanes: 3 });
	expect(agentLimits({ totalGb: 64, availableGb: 60, cpus: 4 }, { lanes: 2, workers: 2 })).toMatchObject({ lanes: 2, reason: "cpu" });
});

test("config values are hard caps, never raised and never the only number", () => {
	expect(agentLimits(mac, none, { lanes: 2, workers: 1 })).toMatchObject({ lanes: 2, workers: 1 });
	expect(agentLimits(mac, { lanes: 2, workers: 0 }, { lanes: 2 })).toMatchObject({ lanes: 2, reason: "cap" });
	expect(waitText("cap", { lanes: 2 })).toBe("동시 세션 한도(2개)에 도달해 대기 중");
	expect(agentLimits({ ...mac, availableGb: 11.2 }, none, { lanes: 10, workers: 10 })).toMatchObject({ lanes: 1, workers: 3 });
	expect(agentLimits(mac, none, { lanes: 0, workers: Number.NaN })).toMatchObject({ lanes: 4, workers: 2 });
});

test("macOS readings: vm_stat counts free + inactive + speculative pages, memory_pressure gives a fraction", () => {
	const vm = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:      532227.\nPages active:     1083259.\nPages inactive:   1058652.\nPages speculative:  31260.\n";
	expect(vmStatAvailableBytes(vm)).toBe((532227 + 1058652 + 31260) * 16384);
	expect(vmStatAvailableBytes("nothing here")).toBeUndefined();
	expect(memoryPressureFreeFraction("System-wide memory free percentage: 87%")).toBe(0.87);
	expect(memoryPressureFreeFraction("")).toBeUndefined();
});

test("this machine's sample is sane", async () => {
	const m = await readMachine();
	expect(m.totalGb).toBeGreaterThan(0);
	expect(m.availableGb).toBeGreaterThan(0);
	expect(m.availableGb).toBeLessThanOrEqual(m.totalGb);
});

// The Mac mini on 2026-10-29 01:32Z: 16 GB, 4.3 GB available, one lane running; the old 8 GB reserve kept the second lane waiting.
test("a 16 GB machine with 4.3 GB available starts a second lane", () => {
	expect(agentLimits({ totalGb: 16, availableGb: 4.3, cpus: 10 }, { lanes: 1, workers: 0 })).toMatchObject({ lanes: 2, spare: 1 });
	expect(agentLimits({ totalGb: 16, availableGb: 3, cpus: 10 }, { lanes: 1, workers: 0 })).toMatchObject({ lanes: 1, reason: "memory" });
});

// The Mac mini on 2026-11-11: load 105-120 on 10 cores; lanes and workers kept starting because only memory and core counts were read.
test("a load above the core count starts no further lane, gives the smallest worker allowance and the CPU reason", () => {
	const busy = { ...mac, load1: 14 };
	expect(overloaded(14, 12)).toBe(true);
	expect(overloaded(12, 12)).toBe(false);
	expect(agentLimits(busy, { lanes: 1, workers: 0 })).toMatchObject({ lanes: 1, workers: 1, reason: "cpu" });
	expect(agentLimits({ ...busy, load1: 11 }, { lanes: 1, workers: 0 }).lanes).toBeGreaterThan(1);
	expect(waitText("cpu")).toBe("CPU 여유가 없어 대기 중");
});

test("with nothing running one lane is always allowed, even at a high load; the config caps stay", () => {
	expect(agentLimits({ ...mac, load1: 100 }, none)).toMatchObject({ lanes: 1, workers: 1 });
	expect(agentLimits({ ...mac, load1: 100 }, { lanes: 2, workers: 0 }, { lanes: 2 })).toMatchObject({ lanes: 2, reason: "cap" });
});

test("the machine reading starts no synchronous child process; a refresh reads through the async runner", async () => {
	const sync = spyOn(Bun, "spawnSync");
	setMachineProbe(undefined);
	try {
		limitsNow(none, {});
		sampleMachine();
		await refreshMachine(async () => "");
		expect(sync).not.toHaveBeenCalled();
	} finally {
		sync.mockRestore();
		setMachineProbe(() => ({ totalGb: 64, availableGb: 56, cpus: 16 }));
	}
});

test.if(process.platform === "darwin")("a refresh keeps the smaller of the vm_stat and memory_pressure readings as the newest sample", async () => {
	const vm = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 65536.\nPages inactive: 0.\nPages speculative: 0.\n";
	setMachineProbe(undefined);
	try {
		const m = await refreshMachine(async cmd => (cmd[0] === "vm_stat" ? vm : "System-wide memory free percentage: 100%"));
		expect(m.availableGb).toBeCloseTo(1);
		expect(sampleMachine().availableGb).toBeCloseTo(1);
	} finally {
		setMachineProbe(() => ({ totalGb: 64, availableGb: 56, cpus: 16 }));
	}
});

test("vmStatAvailableBytes discounts reclaimable pages by compressor occupancy and swap usage while keeping free pages as floor", () => {
	const vm = [
		"Mach Virtual Memory Statistics: (page size of 16384 bytes)",
		"Pages free: 100000.",
		"Pages inactive: 200000.",
		"Pages speculative: 40000.",
		"Pages occupied by compressor: 200000.",
	].join("\n");
	expect(vmStatAvailableBytes(vm)).toBe((100000 + 40000) * 16384);
	const heavy = [
		"Mach Virtual Memory Statistics: (page size of 16384 bytes)",
		"Pages free: 100000.",
		"Pages inactive: 200000.",
		"Pages speculative: 40000.",
		"Pages occupied by compressor: 260000.",
	].join("\n");
	expect(vmStatAvailableBytes(heavy)).toBe(100000 * 16384);
	expect(swapUsedBytes("vm.swapusage: total = 2048.00M  used = 886.50M  free = 1161.50M  (encrypted)")).toBe(Math.round(886.5 * 1024 ** 2));
	expect(vmStatAvailableBytes(vm, "vm.swapusage: total = 2048.00M  used = 512.00M  free = 1536.00M")).toBe(100000 * 16384 + Math.max(0, 40000 * 16384 - 512 * 1024 ** 2));
});

test("owner-priority lanes get +1 slot headroom above lanes cap when resources allow, while still respecting memory and CPU overload", () => {
	expect(agentLimits(mac, { lanes: 2, workers: 0 }, { lanes: 2 })).toMatchObject({ lanes: 2, reason: "cap" });
	const boosted = agentLimits(mac, { lanes: 2, workers: 0 }, { lanes: 2, priority: true });
	expect(boosted.lanes).toBe(3);
	expect(boosted.reason).toBeUndefined();
	expect(agentLimits(mac, { lanes: 3, workers: 0 }, { lanes: 2, priority: true })).toMatchObject({ lanes: 3, reason: "cap" });
	expect(agentLimits({ ...mac, availableGb: 7.7 }, { lanes: 2, workers: 0 }, { lanes: 2, priority: true })).toMatchObject({ lanes: 2, reason: "memory" });
	expect(agentLimits({ ...mac, load1: 14 }, { lanes: 2, workers: 0 }, { lanes: 2, priority: true })).toMatchObject({ lanes: 2, reason: "cpu" });
});

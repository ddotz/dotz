import { oneShotStore } from "./outlang.ts";
import { rolesOn, runtimeIdOf, workerRuntimeId } from "./runtime/runtime-id.ts";

export type CredentialStore = "omo" | "omp";
const STORES: CredentialStore[] = ["omo", "omp"];
const isStore = (id: string | undefined): id is CredentialStore => STORES.some(s => s === id);
const readers = (): (string | undefined)[] => [
	runtimeIdOf("orchestrator"),
	runtimeIdOf("lane"),
	workerRuntimeId(),
	oneShotStore(),
	...(rolesOn("omo") ? ["omo"] : []),
	...(rolesOn("omp") ? ["omp"] : []),
];

export const credentialStores = (): CredentialStore[] => STORES.filter(s => readers().includes(s));
export const hasCredentialStore = (): boolean => credentialStores().length > 0;
export const usesOmo = (): boolean => readers().includes("omo");
export const usesOmp = (): boolean => readers().includes("omp");
export const loginVia = (): CredentialStore => readers().find(isStore) ?? "omp";
export const OMP_LOGIN_BLOCKED: ReadonlySet<string> = new Set(["antigravity-cli"]);

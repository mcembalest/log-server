// Account-aware routing: a declarative registry over six orthogonal axes (account, payer, model, harness, compute
// host, data domain), a deterministic validator, a no-spend dry-run planner, an entitlement-aware failover-chain
// guard, and a passive shadow-telemetry contract with the evidence gate for promoting a policy to enforcement.
// Everything here is pure: no reads of auth.json, Keychain, config or the clock, no network, no writes, no probes.
// Live state (provider health, host capacity, quota pressure, verified entitlements, verified credit balances) comes
// in as optional snapshots; whatever is missing is reported as "unknown", never assumed healthy or entitled.
// Auth slots are referenced by name and never hold secrets. See docs/account-routing.md.
import type { FailoverPolicy, ProviderHealthEntry } from "./failover.ts";
import type { HostCapacity, QuotaPressureEntry } from "../workers/capacity.ts";
import { ANTHROPIC_PERSONAL_KEY, MODELS, type AnthropicAccount, type ModelRef } from "./models.ts";
import { geminiWorkerModelId, isGeminiWorkerModel, WORKER_HARNESS, WORKER_MODELS } from "./drivers.ts";
import { LOCAL_PROVIDER_ID } from "./local.ts";

// ---------------------------------------------------------------------------------------------------------------
// Registry types
// ---------------------------------------------------------------------------------------------------------------

export type OrgBoundary = "work" | "personal" | "local" | (string & {});
export type AccountKind = "org" | "individual" | "host";
/**
 * How a payer funds usage.
 * - free_tier: opportunistic free allowance (no spend, no guarantee).
 * - bundled_subscription: a consumer bundle. NEVER implies API or frontier-model access, whatever a comment says.
 * - native_subscription: the provider's own plan, used through a harness that plan supports.
 * - api_credits: prepaid / included API credits (balance unknown unless verified).
 * - paid_overage: out-of-pocket metered spend. Needs explicit request or explicit domain consent.
 * - free_local: a model on owned hardware.
 */
export type BillingClass = "free_tier" | "bundled_subscription" | "native_subscription" | "api_credits" | "paid_overage" | "free_local";
export type HarnessKind = "pi" | "claude-code" | "codex" | "local" | "agy" | (string & {});
export type Capability = "chat" | "codemode" | "vision" | "sys1" | "worker" | "contained" | (string & {});
export type Locality = "local" | "contained" | "remote_rex" | "cloud";
export type Sensitivity = "public" | "internal" | "confidential";
/** What a model needs from its payer: an API entitlement, the provider's own plan, a bundle's own app features, or nothing. */
export type ModelAccess = "api" | "native_plan" | "bundle_app" | "local";
export type RouteRole = "thread" | "worker";

/** (a) Entitlement provenance: self-reported/declared, verified by observation, or unknown. Never inferred. */
export type EntitlementStatus = "declared" | "verified" | "unknown";
export interface Entitlement {
	status: EntitlementStatus;
	/** Whether this payer covers API-only (frontier API) models. Ignored (always false) for bundled_subscription. */
	apiAccess: boolean;
}

export const BILLING_CLASSES: readonly BillingClass[] = ["free_tier", "bundled_subscription", "native_subscription", "api_credits", "paid_overage", "free_local"];
export const LOCALITIES: readonly Locality[] = ["local", "contained", "remote_rex", "cloud"];
export const ENTITLEMENT_STATUSES: readonly EntitlementStatus[] = ["declared", "verified", "unknown"];
export const MODEL_ACCESS: readonly ModelAccess[] = ["api", "native_plan", "bundle_app", "local"];
export const DEFAULT_BILLING_PREFERENCE: readonly BillingClass[] = ["native_subscription", "bundled_subscription", "free_tier", "api_credits", "free_local", "paid_overage"];
export const DEFAULT_LOCALITY_PREFERENCE: readonly Locality[] = ["local", "contained", "remote_rex", "cloud"];
const CREDIT_CLASSES: readonly BillingClass[] = ["api_credits", "paid_overage"];

/** Axis 1: who is acting / whose identity a sign-in belongs to. */
export interface AccountEntry {
	accountId: string;
	principal: string;
	orgBoundary: OrgBoundary;
	/** Defaults: boundary "work" → org, "local" → host, else individual. Org payers need approved domains. */
	kind?: AccountKind;
	/** The existing AnthropicAccount slot this account corresponds to (threads.account / workers.account). */
	anthropicAccount?: AnthropicAccount;
}

/** Axis 2: what pays. `authSlot` names an existing credential slot; it is never a secret. */
export interface PayerEntry {
	payerId: string;
	accountId: string;
	billingClass: BillingClass;
	/** Provider id as used by pi-ai / failover health / quota pressure ("anthropic", "google", "agy", "local"). */
	provider: string;
	authSlot: string;
	entitlement: Entitlement;
	/** If set, the harnesses this credential works through (a pi auth slot is not a Claude Code sign-in). */
	harnesses?: HarnessKind[];
	/** If set, the only domains this payer may serve. Required for payers of org accounts. */
	allowedDomains?: string[];
	quotaKey?: string;
	healthKey?: string;
}

/** Axes 3 + 4: the model and the harness it runs through. */
export interface ModelEntry {
	modelId: string;
	modelRef: ModelRef;
	harness: HarnessKind;
	access: ModelAccess;
	capabilities: Capability[];
	alias?: string;
	workerId?: string;
}

/** Axis 5: where the work runs. Static limits; live state arrives as HostCapacity. */
export interface HostEntry {
	hostId: string;
	locality: Locality;
	capabilities?: Capability[];
	maxConcurrency?: number;
	minFreeMemMiB?: number;
	minFreeDiskMiB?: number;
	allowedBoundaries?: OrgBoundary[];
}

/** A binding of model × payer onto allowed hosts: the unit the planner chooses between. */
export interface RouteEntry {
	routeId: string;
	modelId: string;
	payerId: string;
	hostIds: string[];
}

/** Axis 6: the data domain / goal and its policy. */
export interface DomainPolicy {
	domainId: string;
	orgBoundary: OrgBoundary;
	sensitivity: Sensitivity;
	allowedAccounts: string[];
	allowedPayers: string[];
	/** Per-provider default payer. Unlisted providers default to their first allowedPayers entry usable by the harness. */
	defaultPayers?: Record<string, string>;
	/** Consent for falling back onto a paid_overage payer the request didn't name. */
	allowPaidFallback: boolean;
	requiredCapabilities?: Capability[];
	crossBoundaryAuthorized?: OrgBoundary[];
	preferredRoutes?: string[];
	billingPreference?: BillingClass[];
	localityPreference?: Locality[];
	requireKnownCapacity?: boolean;
	requireKnownQuota?: boolean;
	/** Even the primary payer must be verified, not just declared. */
	requireVerifiedEntitlement?: boolean;
}

export interface RoutingRegistry {
	version: 2;
	accounts: AccountEntry[];
	payers: PayerEntry[];
	models: ModelEntry[];
	hosts: HostEntry[];
	routes: RouteEntry[];
	domains: DomainPolicy[];
}

/** Canonical health identity key scoped to a provider + account pair (e.g. "anthropic:work", "anthropic:personal"). */
export const providerAccountHealthKey = (provider: string, accountId: string): string => `${provider}:${accountId}`;

export const accountKind = (a: AccountEntry): AccountKind => a.kind ?? (a.orgBoundary === "work" ? "org" : a.orgBoundary === "local" ? "host" : "individual");

// ---------------------------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------------------------

export type RegistryErrorCode =
	| "invalid_version"
	| "missing_id"
	| "duplicate_id"
	| "dangling_reference"
	| "missing_auth_slot"
	| "secret_like_auth_slot"
	| "invalid_billing_class"
	| "invalid_entitlement"
	| "bundled_api_claim"
	| "invalid_model_access"
	| "invalid_locality"
	| "invalid_concurrency"
	| "empty_route_hosts"
	| "provider_mismatch"
	| "payer_harness_mismatch"
	| "cross_boundary_leak"
	| "payer_domain_mismatch"
	| "org_payer_without_approved_domains"
	| "default_payer_mismatch"
	| "host_boundary_leak"
	| "paid_fallback_without_paid_payer"
	| "paid_only_without_paid_consent";

export interface RegistryError {
	code: RegistryErrorCode;
	path: string;
	message: string;
}

export interface RegistryValidation {
	ok: boolean;
	errors: RegistryError[];
}

const SECRET_LIKE = [/^sk-/i, /^AIza/, /^ghp_/, /^xox[abp]-/, /^eyJ[A-Za-z0-9_-]{10,}\./, /^[A-Za-z0-9+/_=-]{40,}$/];
const isSecretLike = (s: string) => SECRET_LIKE.some((r) => r.test(s));

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const uniqSorted = <T extends string>(xs: T[]): T[] => [...new Set(xs)].sort(cmp);

const indexBy = <T>(items: T[], id: (t: T) => string) => {
	const map = new Map<string, T>();
	for (const t of items) if (!map.has(id(t))) map.set(id(t), t);
	return map;
};

/** Pure, deterministic: same registry in, same sorted error list out. */
export const validateRoutingRegistry = (registry: RoutingRegistry): RegistryValidation => {
	const errors: RegistryError[] = [];
	const err = (code: RegistryErrorCode, path: string, message: string) => void errors.push({ code, path, message });
	if (registry?.version !== 2) err("invalid_version", "version", `unsupported registry version ${String(registry?.version)}`);
	const r = {
		accounts: registry?.accounts ?? [],
		payers: registry?.payers ?? [],
		models: registry?.models ?? [],
		hosts: registry?.hosts ?? [],
		routes: registry?.routes ?? [],
		domains: registry?.domains ?? [],
	};

	const ids = <T>(kind: string, items: T[], id: (t: T) => string) => {
		const seen = new Set<string>();
		items.forEach((t, i) => {
			const v = id(t);
			if (!v) err("missing_id", `${kind}[${i}]`, `${kind}[${i}] has no id`);
			else if (seen.has(v)) err("duplicate_id", `${kind}[${i}]`, `duplicate ${kind} id '${v}'`);
			seen.add(v);
		});
	};
	ids("accounts", r.accounts, (a) => a.accountId);
	ids("payers", r.payers, (p) => p.payerId);
	ids("models", r.models, (m) => m.modelId);
	ids("hosts", r.hosts, (h) => h.hostId);
	ids("routes", r.routes, (x) => x.routeId);
	ids("domains", r.domains, (d) => d.domainId);

	const accounts = indexBy(r.accounts, (a) => a.accountId);
	const payers = indexBy(r.payers, (p) => p.payerId);
	const models = indexBy(r.models, (m) => m.modelId);
	const hosts = indexBy(r.hosts, (h) => h.hostId);
	const routes = indexBy(r.routes, (x) => x.routeId);
	const domains = indexBy(r.domains, (d) => d.domainId);
	const dangling = (path: string, kind: string, id: string) => err("dangling_reference", path, `unknown ${kind} '${id}'`);

	r.payers.forEach((p, i) => {
		const path = `payers[${i}]`;
		const acct = accounts.get(p.accountId);
		if (!acct) dangling(`${path}.accountId`, "account", p.accountId);
		if (!BILLING_CLASSES.includes(p.billingClass)) err("invalid_billing_class", `${path}.billingClass`, `invalid billing class '${String(p.billingClass)}'`);
		if (!p.entitlement || !ENTITLEMENT_STATUSES.includes(p.entitlement.status) || typeof p.entitlement.apiAccess !== "boolean")
			err("invalid_entitlement", `${path}.entitlement`, `payer '${p.payerId}' needs entitlement { status: declared|verified|unknown, apiAccess: boolean }`);
		else if (p.billingClass === "bundled_subscription" && p.entitlement.apiAccess)
			err("bundled_api_claim", `${path}.entitlement.apiAccess`, `payer '${p.payerId}' is a consumer bundle; a bundle never includes API or frontier-model access`);
		if (!p.authSlot || !String(p.authSlot).trim()) err("missing_auth_slot", `${path}.authSlot`, `payer '${p.payerId}' has no auth slot`);
		else if (isSecretLike(p.authSlot)) err("secret_like_auth_slot", `${path}.authSlot`, `payer '${p.payerId}' auth slot looks like a raw secret; reference a slot name instead`);
		(p.allowedDomains ?? []).forEach((d, j) => {
			if (!domains.has(d)) dangling(`${path}.allowedDomains[${j}]`, "domain", d);
		});
		if (acct && accountKind(acct) === "org" && !p.allowedDomains?.length)
			err("org_payer_without_approved_domains", `${path}.allowedDomains`, `payer '${p.payerId}' of org account '${acct.accountId}' must list its approved domains`);
	});

	r.models.forEach((m, i) => {
		if (!MODEL_ACCESS.includes(m.access)) err("invalid_model_access", `models[${i}].access`, `invalid model access '${String(m.access)}'`);
	});

	r.hosts.forEach((h, i) => {
		const path = `hosts[${i}]`;
		if (!LOCALITIES.includes(h.locality)) err("invalid_locality", `${path}.locality`, `invalid locality '${String(h.locality)}'`);
		if (h.maxConcurrency !== undefined && !(Number.isInteger(h.maxConcurrency) && h.maxConcurrency > 0))
			err("invalid_concurrency", `${path}.maxConcurrency`, `maxConcurrency must be a positive integer`);
	});

	r.routes.forEach((x, i) => {
		const path = `routes[${i}]`;
		const model = models.get(x.modelId);
		const payer = payers.get(x.payerId);
		if (!model) dangling(`${path}.modelId`, "model", x.modelId);
		if (!payer) dangling(`${path}.payerId`, "payer", x.payerId);
		if (!x.hostIds?.length) err("empty_route_hosts", `${path}.hostIds`, `route '${x.routeId}' has no hosts`);
		(x.hostIds ?? []).forEach((h, j) => {
			if (!hosts.has(h)) dangling(`${path}.hostIds[${j}]`, "host", h);
		});
		if (model && payer && model.modelRef.provider !== payer.provider)
			err("provider_mismatch", path, `route '${x.routeId}' runs ${model.modelRef.provider} model '${model.modelId}' on ${payer.provider} payer '${payer.payerId}'`);
		if (model && payer && payer.harnesses && !payer.harnesses.includes(model.harness))
			err("payer_harness_mismatch", path, `route '${x.routeId}' runs harness '${model.harness}' on payer '${payer.payerId}' (works through ${payer.harnesses.join(", ")})`);
	});

	r.domains.forEach((d, i) => {
		const path = `domains[${i}]`;
		const authorized = new Set<string>([d.orgBoundary, ...(d.crossBoundaryAuthorized ?? [])]);
		(d.allowedAccounts ?? []).forEach((a, j) => {
			const acct = accounts.get(a);
			if (!acct) return dangling(`${path}.allowedAccounts[${j}]`, "account", a);
			if (!authorized.has(acct.orgBoundary))
				err("cross_boundary_leak", `${path}.allowedAccounts[${j}]`, `${d.orgBoundary} domain '${d.domainId}' allows ${acct.orgBoundary} account '${a}' without explicit authorization`);
		});
		const allowedAccounts = new Set(d.allowedAccounts ?? []);
		const classes: BillingClass[] = [];
		(d.allowedPayers ?? []).forEach((pid, j) => {
			const p = payers.get(pid);
			if (!p) return dangling(`${path}.allowedPayers[${j}]`, "payer", pid);
			classes.push(p.billingClass);
			const acct = accounts.get(p.accountId);
			if (acct && (!authorized.has(acct.orgBoundary) || !allowedAccounts.has(acct.accountId)))
				err("cross_boundary_leak", `${path}.allowedPayers[${j}]`, `domain '${d.domainId}' allows payer '${pid}' of ${acct.orgBoundary} account '${acct.accountId}' that the domain does not authorize`);
			if (p.allowedDomains && !p.allowedDomains.includes(d.domainId))
				err("payer_domain_mismatch", `${path}.allowedPayers[${j}]`, `payer '${pid}' is approved only for [${p.allowedDomains.join(", ")}]`);
		});
		for (const provider of Object.keys(d.defaultPayers ?? {}).sort(cmp)) {
			const pid = d.defaultPayers![provider];
			const p = payers.get(pid);
			if (!p) dangling(`${path}.defaultPayers.${provider}`, "payer", pid);
			else if (p.provider !== provider || !(d.allowedPayers ?? []).includes(pid))
				err("default_payer_mismatch", `${path}.defaultPayers.${provider}`, `default ${provider} payer '${pid}' must be an allowed ${provider} payer`);
		}
		(d.preferredRoutes ?? []).forEach((rid, j) => {
			if (!routes.has(rid)) dangling(`${path}.preferredRoutes[${j}]`, "route", rid);
		});
		if (d.allowPaidFallback && classes.length && !classes.includes("paid_overage"))
			err("paid_fallback_without_paid_payer", `${path}.allowPaidFallback`, `domain '${d.domainId}' allows paid fallback but authorizes no paid_overage payer`);
		if (!d.allowPaidFallback && classes.length > 1 && classes.every((k) => k === "paid_overage"))
			err("paid_only_without_paid_consent", `${path}.allowPaidFallback`, `domain '${d.domainId}' has only paid_overage payers but allowPaidFallback is false`);
		(d.preferredRoutes ?? []).forEach((rid, j) => {
			for (const hid of routes.get(rid)?.hostIds ?? []) {
				const h = hosts.get(hid);
				if (h?.allowedBoundaries && !h.allowedBoundaries.includes(d.orgBoundary))
					err("host_boundary_leak", `${path}.preferredRoutes[${j}]`, `preferred route '${rid}' places ${d.orgBoundary} data on host '${hid}' (allows ${h.allowedBoundaries.join(", ")})`);
			}
		});
	});

	errors.sort((a, b) => cmp(a.path, b.path) || cmp(a.code, b.code) || cmp(a.message, b.message));
	return { ok: errors.length === 0, errors };
};

// ---------------------------------------------------------------------------------------------------------------
// Dry-run planner
// ---------------------------------------------------------------------------------------------------------------

export interface RouteRequest {
	domainId: string;
	role?: RouteRole;
	requiredCapabilities?: Capability[];
	/** Strict: only this payer may serve the request (no fallback to another payer), and it must be authorized. */
	requestedPayer?: string;
	requestedModel?: string;
	requestedHost?: string;
	/** Per-provider account selection: applies only to candidates of the named provider. */
	providerAccounts?: Record<string, string>;
	/** May only tighten policy: `false` forbids paid fallback; `true` never grants what the domain does not. */
	allowPaidFallbackOverride?: boolean;
	/** This plan is a failover hop: every payer counts as a fallback (verified entitlement required). */
	fallbackHop?: boolean;
}

/** (c) Remaining credit balance. Only a verified observation is a number; everything else is "unknown". */
export type CreditBalance = { status: "verified"; remainingUsd: number; observedAt: number } | { status: "unknown" };
export interface CreditBalanceObservation {
	remainingUsd: number;
	verified: boolean;
	observedAt: number;
}

export interface RuntimeState {
	now?: number;
	health?: Record<string, ProviderHealthEntry>;
	failover?: Pick<FailoverPolicy, "cooldownMs">;
	hosts?: Record<string, HostCapacity>;
	inFlight?: Record<string, number>;
	quotas?: Record<string, QuotaPressureEntry>;
	/** Verified entitlement observations by payerId (e.g. from passive shadow evidence). Bundles never gain API access. */
	entitlements?: Record<string, Partial<Entitlement>>;
	/** Credit balances by payerId; unverified observations are treated as unknown. */
	creditBalances?: Record<string, CreditBalanceObservation>;
	requireKnownCapacity?: boolean;
	requireKnownQuota?: boolean;
}

export type KnownState = "known" | "unknown";

export type RejectionCode =
	| "requested_model_mismatch"
	| "requested_host_mismatch"
	| "requested_payer_mismatch"
	| "provider_account_mismatch"
	| "account_not_allowed"
	| "cross_boundary"
	| "payer_not_allowed"
	| "payer_domain_restricted"
	| "payer_harness_mismatch"
	| "missing_auth_slot"
	| "bundled_no_api_entitlement"
	| "no_api_entitlement"
	| "entitlement_unknown"
	| "entitlement_unverified"
	| "paid_overage_not_authorized"
	| "host_boundary"
	| "missing_capability"
	| "provider_tripped"
	| "quota_pressure"
	| "quota_unknown"
	| "credit_balance_exhausted"
	| "capacity_unknown"
	| "host_memory_pressure"
	| "host_disk_pressure"
	| "host_saturated";

/** Codes that depend on live state; everything else is static policy. */
const RUNTIME_CODES = new Set<RejectionCode>(["provider_tripped", "quota_pressure", "quota_unknown", "credit_balance_exhausted", "capacity_unknown", "host_memory_pressure", "host_disk_pressure", "host_saturated"]);
const AUTH_CODES = new Set<RejectionCode>(["cross_boundary", "account_not_allowed", "payer_not_allowed", "payer_domain_restricted"]);

export interface Rejection {
	code: RejectionCode;
	reason: string;
}

export interface RouteCandidate {
	routeId: string;
	modelId: string;
	modelRef: ModelRef;
	harness: HarnessKind;
	access: ModelAccess;
	payerId: string;
	accountId: string;
	billingClass: BillingClass;
	entitlementStatus: EntitlementStatus;
	hostId: string;
	locality: Locality;
	capacityState: KnownState;
	quotaState: KnownState;
	healthState: KnownState;
	/** The route policy would pick with perfect health (static checks only). */
	primary: boolean;
	viable: boolean;
	selected: boolean;
	rank: number | null;
	rejections: Rejection[];
}

export type BlockReason =
	| "invalid_registry"
	| "unknown_domain"
	| "unknown_requested_payer"
	| "requested_payer_not_authorized"
	| "unknown_requested_model"
	| "unknown_requested_host"
	| "no_routes"
	| "no_viable_candidate";

export interface SelectedRoute {
	routeId: string;
	modelId: string;
	modelRef: ModelRef;
	harness: HarnessKind;
	payerId: string;
	accountId: string;
	billingClass: BillingClass;
	hostId: string;
	locality: Locality;
}

export type FundingUsage = "native_plan" | "bundled_plan" | "free_tier" | "api_credits" | "paid_overage" | "local";
const USAGE_OF: Record<BillingClass, FundingUsage> = {
	native_subscription: "native_plan",
	bundled_subscription: "bundled_plan",
	free_tier: "free_tier",
	api_credits: "api_credits",
	paid_overage: "paid_overage",
	free_local: "local",
};

/** Who funds the selected route, kept apart from valuation (none at plan time) and balance (unknown unless verified). */
export interface Funding {
	role: RouteRole;
	usage: FundingUsage;
	billingClass: BillingClass;
	authSlot: string;
	entitlement: Entitlement;
	creditBalance: CreditBalance;
	effectiveThreadPayer: string | null;
	effectiveWorkerPayer: string | null;
}

export interface RoutePlan {
	ok: boolean;
	dryRun: true;
	domainId: string;
	role: RouteRole;
	route: SelectedRoute | null;
	blockReason: BlockReason | null;
	blockCodes: RejectionCode[];
	requestedPayer: string | null;
	requestedPayerSource: "request" | "policy_primary" | "fallback_hop";
	effectivePayer: string | null;
	fallbackUsed: boolean;
	paidFallbackUsed: boolean;
	paidFallbackAllowed: boolean;
	funding: Funding | null;
	capacityState: KnownState;
	quotaState: KnownState;
	healthState: KnownState;
	candidates: RouteCandidate[];
	registryErrors: RegistryError[];
}

const quotaFor = (quotas: Record<string, QuotaPressureEntry>, key: string): QuotaPressureEntry | undefined =>
	quotas[key] ?? (key === "google" ? quotas.agy : undefined); // admissionBlockers' google→agy alias

/** Entitlement after applying runtime observations; a bundle never gains API access. */
export const effectiveEntitlement = (payer: PayerEntry, runtime: RuntimeState = {}): Entitlement => {
	const seen = runtime.entitlements?.[payer.payerId];
	const status = seen?.status && ENTITLEMENT_STATUSES.includes(seen.status) ? seen.status : payer.entitlement.status;
	const apiAccess = payer.billingClass === "bundled_subscription" ? false : (seen?.apiAccess ?? payer.entitlement.apiAccess);
	return { status, apiAccess };
};

export const creditBalanceOf = (payerId: string, runtime: RuntimeState = {}): CreditBalance => {
	const b = runtime.creditBalances?.[payerId];
	return b && b.verified && Number.isFinite(b.remainingUsd) ? { status: "verified", remainingUsd: b.remainingUsd, observedAt: b.observedAt } : { status: "unknown" };
};

/** Pure, deterministic, no spend: evaluates every route × host candidate and returns the auditable decision. */
export const planRoute = (registry: RoutingRegistry, request: RouteRequest, runtime: RuntimeState = {}): RoutePlan => {
	const validation = validateRoutingRegistry(registry);
	const needCaps0 = request.requiredCapabilities ?? [];
	const role: RouteRole = request.role ?? (needCaps0.includes("worker") ? "worker" : "thread");
	const base = {
		dryRun: true as const,
		domainId: request.domainId,
		role,
		route: null,
		blockCodes: [] as RejectionCode[],
		requestedPayer: request.requestedPayer ?? null,
		requestedPayerSource: (request.requestedPayer ? "request" : request.fallbackHop ? "fallback_hop" : "policy_primary") as RoutePlan["requestedPayerSource"],
		effectivePayer: null,
		fallbackUsed: false,
		paidFallbackUsed: false,
		paidFallbackAllowed: false,
		funding: null,
		capacityState: "unknown" as KnownState,
		quotaState: (runtime.quotas ? "known" : "unknown") as KnownState,
		healthState: (runtime.health ? "known" : "unknown") as KnownState,
		candidates: [] as RouteCandidate[],
		registryErrors: validation.errors,
	};
	const block = (blockReason: BlockReason, extra: Partial<RoutePlan> = {}): RoutePlan => ({ ...base, ok: false, blockReason, ...extra });
	if (!validation.ok) return block("invalid_registry");

	const accounts = indexBy(registry.accounts, (a) => a.accountId);
	const payers = indexBy(registry.payers, (p) => p.payerId);
	const models = indexBy(registry.models, (m) => m.modelId);
	const hosts = indexBy(registry.hosts, (h) => h.hostId);
	const domain = registry.domains.find((d) => d.domainId === request.domainId);
	if (!domain) return block("unknown_domain");

	const authorized = new Set<string>([domain.orgBoundary, ...(domain.crossBoundaryAuthorized ?? [])]);
	const allowedAccounts = new Set(domain.allowedAccounts);
	const allowedPayers = new Set(domain.allowedPayers);
	const payerAuthorized = (p: PayerEntry) => {
		const acct = accounts.get(p.accountId);
		return !!acct && authorized.has(acct.orgBoundary) && allowedAccounts.has(acct.accountId) && allowedPayers.has(p.payerId) && (!p.allowedDomains || p.allowedDomains.includes(domain.domainId));
	};

	if (request.requestedPayer) {
		const p = payers.get(request.requestedPayer);
		if (!p) return block("unknown_requested_payer");
		// An explicit payer the domain does not authorize blocks outright: never silently re-route across a boundary.
		if (!payerAuthorized(p)) return block("requested_payer_not_authorized");
	}
	if (request.requestedModel && !models.has(request.requestedModel)) return block("unknown_requested_model");
	if (request.requestedHost && !hosts.has(request.requestedHost)) return block("unknown_requested_host");

	const paidFallbackAllowed = domain.allowPaidFallback === true && request.allowPaidFallbackOverride !== false;
	const requireCapacity = !!(runtime.requireKnownCapacity || domain.requireKnownCapacity);
	const requireQuota = !!(runtime.requireKnownQuota || domain.requireKnownQuota);
	const needCaps = uniqSorted([...(domain.requiredCapabilities ?? []), ...needCaps0, ...(role === "worker" ? ["worker"] : [])]);
	const pref = domain.preferredRoutes ?? [];
	const prefIndex = (id: string) => (pref.includes(id) ? pref.indexOf(id) : pref.length);
	const billingPref = domain.billingPreference ?? DEFAULT_BILLING_PREFERENCE;
	const localityPref = domain.localityPreference ?? DEFAULT_LOCALITY_PREFERENCE;
	const rankOf = <T>(list: readonly T[], v: T) => (list.includes(v) ? list.indexOf(v) : list.length);
	// Default payer per provider (and harness): explicit map, else the first allowed payer usable through the harness.
	const isDefaultPayer = (p: PayerEntry, m: ModelEntry) => {
		const explicit = domain.defaultPayers?.[p.provider];
		if (explicit) return explicit === p.payerId;
		const first = domain.allowedPayers.map((id) => payers.get(id)).find((q) => q && q.provider === p.provider && (!q.harnesses || q.harnesses.includes(m.harness)));
		return first?.payerId === p.payerId;
	};

	const routes = [...registry.routes].sort((a, b) => prefIndex(a.routeId) - prefIndex(b.routeId) || cmp(a.routeId, b.routeId));
	if (!routes.length) return block("no_routes", { paidFallbackAllowed });

	type Work = RouteCandidate & { isDefault: boolean; headroom: number };
	const candidates: Work[] = [];
	for (const route of routes) {
		const model = models.get(route.modelId)!;
		const payer = payers.get(route.payerId)!;
		const acct = accounts.get(payer.accountId)!;
		const ent = effectiveEntitlement(payer, runtime);
		for (const hostId of route.hostIds) {
			const host = hosts.get(hostId)!;
			const rej: Rejection[] = [];
			const no = (code: RejectionCode, reason: string) => void rej.push({ code, reason });

			if (request.requestedModel && route.modelId !== request.requestedModel) no("requested_model_mismatch", `model '${route.modelId}' is not the requested '${request.requestedModel}'`);
			if (request.requestedHost && hostId !== request.requestedHost) no("requested_host_mismatch", `host '${hostId}' is not the requested '${request.requestedHost}'`);
			if (request.requestedPayer && payer.payerId !== request.requestedPayer) no("requested_payer_mismatch", `payer '${payer.payerId}' is not the requested '${request.requestedPayer}'`);
			const wantAcct = request.providerAccounts?.[payer.provider];
			if (wantAcct !== undefined && wantAcct !== acct.accountId) no("provider_account_mismatch", `${payer.provider} is selected on account '${wantAcct}', not '${acct.accountId}'`);

			// Authorization: boundary first, then the domain's explicit lists and the payer's approved domains.
			if (!authorized.has(acct.orgBoundary)) no("cross_boundary", `${acct.orgBoundary} account '${acct.accountId}' may not serve ${domain.orgBoundary} domain '${domain.domainId}'`);
			if (!allowedAccounts.has(acct.accountId)) no("account_not_allowed", `account '${acct.accountId}' is not in domain '${domain.domainId}' allowedAccounts`);
			if (!allowedPayers.has(payer.payerId)) no("payer_not_allowed", `payer '${payer.payerId}' is not in domain '${domain.domainId}' allowedPayers`);
			if (payer.allowedDomains && !payer.allowedDomains.includes(domain.domainId)) no("payer_domain_restricted", `payer '${payer.payerId}' is approved only for [${payer.allowedDomains.join(", ")}]`);
			if (payer.harnesses && !payer.harnesses.includes(model.harness)) no("payer_harness_mismatch", `payer '${payer.payerId}' does not work through '${model.harness}'`);
			if (!payer.authSlot) no("missing_auth_slot", `payer '${payer.payerId}' has no auth slot`);

			// Entitlement: a bundle never pays for API/frontier or native-plan models; API models need an API entitlement.
			if (payer.billingClass !== "free_local" && model.access !== "local") {
				if (payer.billingClass === "bundled_subscription" && model.access !== "bundle_app")
					no("bundled_no_api_entitlement", `bundled payer '${payer.payerId}' does not include ${model.access} model '${model.modelId}'`);
				else if (model.access === "api" && !ent.apiAccess) no("no_api_entitlement", `payer '${payer.payerId}' has no API entitlement for '${model.modelId}'`);
				if (ent.status === "unknown") no("entitlement_unknown", `payer '${payer.payerId}' entitlement is unknown`);
				else if (ent.status === "declared" && (domain.requireVerifiedEntitlement || request.fallbackHop))
					no("entitlement_unverified", `payer '${payer.payerId}' entitlement is declared, not verified`);
			}

			// Billing: out-of-pocket spend only when the request names the payer or the domain consents.
			if (payer.billingClass === "paid_overage" && payer.payerId !== request.requestedPayer && !paidFallbackAllowed)
				no("paid_overage_not_authorized", `payer '${payer.payerId}' is paid overage and domain '${domain.domainId}' does not allow paid fallback${domain.allowPaidFallback ? " (request override)" : ""}`);

			if (host.allowedBoundaries && !host.allowedBoundaries.includes(domain.orgBoundary)) no("host_boundary", `host '${hostId}' does not accept ${domain.orgBoundary} data`);

			const have = new Set<string>([...model.capabilities, ...(host.capabilities ?? [])]);
			const missing = needCaps.filter((c) => !have.has(c));
			if (missing.length) no("missing_capability", `missing ${missing.join(", ")}`);

			// Live state. Prefer explicit payer.healthKey, then account-scoped provider:account key, then bare provider key.
			// A tripped entry without a clock to expire it stays tripped.
			const scopedHk = payer.healthKey ?? providerAccountHealthKey(payer.provider, payer.accountId);
			const hk = runtime.health?.[scopedHk] !== undefined ? scopedHk : payer.provider;
			const h = runtime.health?.[hk];
			if (h?.status === "tripped") {
				const cooldown = h.cooldownMs ?? runtime.failover?.cooldownMs;
				const expired = runtime.now !== undefined && h.trippedAt !== undefined && cooldown !== undefined && runtime.now >= h.trippedAt + cooldown;
				if (!expired) no("provider_tripped", `provider '${hk}' is tripped${h.reason ? ` (${h.reason})` : ""}`);
			}
			const cap = runtime.hosts?.[hostId];
			const quotaMap = runtime.quotas ?? cap?.pressure.quotas;
			const quotaState: KnownState = payer.billingClass === "free_local" || quotaMap ? "known" : "unknown";
			if (payer.billingClass !== "free_local") {
				const qk = payer.quotaKey ?? payer.provider;
				const q = quotaMap ? quotaFor(quotaMap, qk) : undefined;
				const reset = q !== undefined && runtime.now !== undefined && q.resetsAt !== undefined && q.resetsAt <= runtime.now;
				if (q && !reset) no("quota_pressure", `quota '${qk}' under pressure (${q.reason})`);
				if (quotaState === "unknown" && requireQuota) no("quota_unknown", `no quota snapshot for '${qk}' and policy requires known quota`);
			}
			const bal = creditBalanceOf(payer.payerId, runtime);
			if (payer.billingClass === "api_credits" && bal.status === "verified" && bal.remainingUsd <= 0)
				no("credit_balance_exhausted", `payer '${payer.payerId}' has no verified credit balance left`);
			const capacityState: KnownState = cap ? "known" : "unknown";
			if (cap) {
				const memLow = host.minFreeMemMiB !== undefined ? cap.freeMiB < host.minFreeMemMiB : cap.pressure.memory;
				const diskLow = host.minFreeDiskMiB !== undefined ? cap.diskFreeMiB !== undefined && cap.diskFreeMiB < host.minFreeDiskMiB : cap.pressure.disk;
				if (memLow) no("host_memory_pressure", `host '${hostId}' memory pressure (${cap.freeMiB} MiB free)`);
				if (diskLow) no("host_disk_pressure", `host '${hostId}' disk pressure (${cap.diskFreeMiB ?? "?"} MiB free)`);
			} else if (requireCapacity) no("capacity_unknown", `no capacity snapshot for host '${hostId}' and policy requires known capacity`);
			const inFlight = runtime.inFlight?.[hostId];
			if (host.maxConcurrency !== undefined && inFlight !== undefined && inFlight >= host.maxConcurrency)
				no("host_saturated", `host '${hostId}' at ${inFlight}/${host.maxConcurrency} concurrent`);

			candidates.push({
				routeId: route.routeId,
				modelId: model.modelId,
				modelRef: model.modelRef,
				harness: model.harness,
				access: model.access,
				payerId: payer.payerId,
				accountId: acct.accountId,
				billingClass: payer.billingClass,
				entitlementStatus: payer.billingClass === "free_local" ? "verified" : ent.status,
				hostId,
				locality: host.locality,
				capacityState,
				quotaState,
				healthState: runtime.health ? "known" : "unknown",
				primary: false,
				viable: false,
				selected: false,
				rank: null,
				rejections: rej,
				isDefault: isDefaultPayer(payer, model),
				headroom: host.maxConcurrency !== undefined ? host.maxConcurrency - (inFlight ?? 0) : 0,
			});
		}
	}

	// Total order: default payer for its provider, domain route preference, billing preference, known capacity and
	// quota before unknown, locality preference, free concurrency, then ids. Ties cannot reorder.
	const order = (a: Work, b: Work) =>
		Number(!a.isDefault) - Number(!b.isDefault) ||
		prefIndex(a.routeId) - prefIndex(b.routeId) ||
		rankOf(billingPref, a.billingClass) - rankOf(billingPref, b.billingClass) ||
		Number(a.capacityState === "unknown") - Number(b.capacityState === "unknown") ||
		Number(a.quotaState === "unknown") - Number(b.quotaState === "unknown") ||
		rankOf(localityPref, a.locality) - rankOf(localityPref, b.locality) ||
		b.headroom - a.headroom ||
		cmp(a.routeId, b.routeId) ||
		cmp(a.hostId, b.hostId);

	// The primary: what policy picks with perfect health. Its payer is the requested payer unless the request named one.
	const statically = candidates.filter((c) => c.rejections.every((x) => RUNTIME_CODES.has(x.code))).sort(order);
	const primary = request.fallbackHop ? undefined : statically[0];
	if (primary) primary.primary = true;
	const requestedPayer = request.requestedPayer ?? primary?.payerId ?? null;
	// A declared (unverified) entitlement may serve the primary payer, never a silent fallback onto another payer.
	for (const c of candidates) {
		if (c.payerId !== requestedPayer && c.entitlementStatus === "declared" && !c.rejections.some((x) => x.code === "entitlement_unverified"))
			c.rejections.push({ code: "entitlement_unverified", reason: `payer '${c.payerId}' entitlement is declared, not verified; fallback needs verified` });
		c.viable = c.rejections.length === 0;
	}
	const viable = candidates.filter((c) => c.viable).sort(order);
	viable.forEach((c, i) => (c.rank = i + 1));
	const publicCandidates: RouteCandidate[] = candidates.map(({ isDefault: _d, headroom: _h, ...c }) => c);
	const pub = (c: Work) => publicCandidates[candidates.indexOf(c)];

	const top = viable[0];
	if (!top) {
		const blockCodes = uniqSorted(candidates.flatMap((c) => c.rejections.map((x) => x.code)));
		const all = (s: "capacityState" | "quotaState"): KnownState => (candidates.length && candidates.every((c) => c[s] === "known") ? "known" : "unknown");
		return block("no_viable_candidate", { blockCodes, candidates: publicCandidates, requestedPayer, paidFallbackAllowed, capacityState: all("capacityState"), quotaState: all("quotaState") });
	}
	top.selected = true;
	pub(top).selected = true;
	const payer = payers.get(top.payerId)!;
	const fallbackUsed = request.fallbackHop ? true : top.payerId !== requestedPayer;
	return {
		...base,
		ok: true,
		blockReason: null,
		route: {
			routeId: top.routeId,
			modelId: top.modelId,
			modelRef: top.modelRef,
			harness: top.harness,
			payerId: top.payerId,
			accountId: top.accountId,
			billingClass: top.billingClass,
			hostId: top.hostId,
			locality: top.locality,
		},
		requestedPayer,
		effectivePayer: top.payerId,
		fallbackUsed,
		paidFallbackUsed: fallbackUsed && top.billingClass === "paid_overage",
		paidFallbackAllowed,
		funding: {
			role,
			usage: USAGE_OF[top.billingClass],
			billingClass: top.billingClass,
			authSlot: payer.authSlot,
			entitlement: payer.billingClass === "free_local" ? { status: "verified", apiAccess: false } : effectiveEntitlement(payer, runtime),
			creditBalance: creditBalanceOf(payer.payerId, runtime),
			effectiveThreadPayer: role === "thread" ? top.payerId : null,
			effectiveWorkerPayer: role === "worker" ? top.payerId : null,
		},
		capacityState: top.capacityState,
		quotaState: top.quotaState,
		healthState: top.healthState,
		candidates: publicCandidates,
	};
};

// ---------------------------------------------------------------------------------------------------------------
// Failover chain guard
// ---------------------------------------------------------------------------------------------------------------

export type HopCode = RejectionCode | BlockReason | "cross_domain_jump" | "unverified_entitlement_jump" | "bundled_entitlement_jump" | "no_route";

export interface FailoverHopDomain {
	domainId: string;
	allowed: boolean;
	effectivePayer: string | null;
	billingClass: BillingClass | null;
	entitlementStatus: EntitlementStatus;
	codes: HopCode[];
}

export interface FailoverHop {
	index: number;
	modelId: string;
	role: "primary" | "fallback";
	allowed: boolean;
	codes: HopCode[];
	domains: FailoverHopDomain[];
}

export interface FailoverChainGuard {
	ok: boolean;
	switchAll: boolean;
	selected: { index: number; modelId: string } | null;
	hops: FailoverHop[];
}

export interface FailoverChainRequest {
	/** Model ids in order, e.g. MODELS aliases from backup.chain. chain[0] is the current/primary model. */
	chain: string[];
	/** Domains of the threads that would move. With switchAll (backup.all) a hop must be allowed in every one. */
	domainIds: string[];
	switchAll: boolean;
	role?: RouteRole;
	requiredCapabilities?: Capability[];
	providerAccounts?: Record<string, string>;
}

/**
 * Pure audit of an ordered backup chain. Each hop after the first is planned as a fallback, so it needs a verified
 * entitlement and may not cross a domain boundary; with switchAll every affected domain must allow it.
 */
export const guardFailoverChain = (registry: RoutingRegistry, req: FailoverChainRequest, runtime: RuntimeState = {}): FailoverChainGuard => {
	const domainIds = req.switchAll ? uniqSorted(req.domainIds) : req.domainIds.slice(0, 1);
	const hops: FailoverHop[] = req.chain.map((modelId, index): FailoverHop => {
		const fallback = index > 0;
		const domains = domainIds.map((domainId): FailoverHopDomain => {
			const plan = planRoute(registry, { domainId, role: req.role, requiredCapabilities: req.requiredCapabilities, providerAccounts: req.providerAccounts, requestedModel: modelId, fallbackHop: fallback }, runtime);
			const mine = plan.candidates.filter((c) => c.modelId === modelId);
			const codes: HopCode[] = plan.blockReason && plan.blockReason !== "no_viable_candidate" ? [plan.blockReason] : [];
			if (!plan.ok) {
				codes.push(...mine.flatMap((c) => c.rejections.map((x) => x.code)).filter((c) => c !== "requested_model_mismatch"));
				if (plan.blockReason === "no_viable_candidate" && !mine.length) codes.push("no_route");
				if (mine.length && mine.every((c) => c.rejections.some((x) => AUTH_CODES.has(x.code)))) codes.push("cross_domain_jump");
				if (fallback && mine.some((c) => c.rejections.some((x) => x.code === "entitlement_unverified" || x.code === "entitlement_unknown"))) codes.push("unverified_entitlement_jump");
				if (mine.some((c) => c.rejections.some((x) => x.code === "bundled_no_api_entitlement"))) codes.push("bundled_entitlement_jump");
			}
			const shown = plan.ok ? plan.candidates.find((c) => c.selected) : mine.find((c) => !c.rejections.some((x) => AUTH_CODES.has(x.code))) ?? mine[0];
			return {
				domainId,
				allowed: plan.ok,
				effectivePayer: plan.effectivePayer,
				billingClass: plan.route?.billingClass ?? shown?.billingClass ?? null,
				entitlementStatus: plan.funding?.entitlement.status ?? shown?.entitlementStatus ?? "unknown",
				codes: uniqSorted(codes),
			};
		});
		const allowed = domains.length > 0 && domains.every((d) => d.allowed);
		return { index, modelId, role: fallback ? "fallback" : "primary", allowed, codes: uniqSorted(domains.flatMap((d) => d.codes)), domains };
	});
	const first = hops.find((h) => h.allowed);
	return { ok: !!first, switchAll: req.switchAll, selected: first ? { index: first.index, modelId: first.modelId } : null, hops };
};

// ---------------------------------------------------------------------------------------------------------------
// Passive shadow telemetry + evidence gate
// ---------------------------------------------------------------------------------------------------------------

export interface TokenUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}
/** USD per million tokens (list prices), e.g. agy.ts NEON_KEY_PRICES. */
export interface TokenPrices {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}
/** (b) Token-priced valuation of measured usage. NOT an invoice and NOT cash out of pocket after credits/plans. */
export interface MeteredValuation {
	kind: "token_priced_valuation";
	usd: number;
	basis: "list_price_per_mtok";
	isInvoice: false;
	isCashOutOfPocket: false;
}

/** What a passive observer saw of an execution that happened anyway. Never a probe sent to measure. */
export interface ObservedExecution {
	source: "passive_observation";
	at?: number;
	payerId?: string;
	hostId?: string;
	latencyMs?: number;
	tokens?: TokenUsage;
	prices?: TokenPrices;
	result?: { ok: boolean; verified: boolean };
	creditBalance?: CreditBalanceObservation;
}

export type ShadowResult = "verified_ok" | "verified_error" | "unverified" | "not_observed";

export interface ShadowTelemetryRecord {
	schema: "log.routing.shadow/1";
	mode: "shadow";
	/** Structural guarantees: a record is never produced for a live probe or a cross-domain route. */
	liveProbe: false;
	crossDomain: false;
	at: number | "unknown";
	domainId: string;
	role: RouteRole;
	requested: { payerId: string | null; source: RoutePlan["requestedPayerSource"] };
	selected: SelectedRoute | null;
	blockReason: BlockReason | null;
	credentialRef: { authSlot: string } | null;
	billingClass: BillingClass | null;
	usage: FundingUsage | null;
	/** (a) */
	entitlement: Entitlement | { status: "unknown"; apiAccess: false };
	effectiveThreadPayer: string | null;
	effectiveWorkerPayer: string | null;
	fallbackUsed: boolean;
	paidFallbackUsed: boolean;
	tokens: TokenUsage | "unknown";
	/** (b) */
	meteredValuation: MeteredValuation | "unknown";
	/** (c) */
	creditBalance: CreditBalance;
	hostId: string | null;
	latencyMs: number | "unknown";
	result: ShadowResult;
}

export type ShadowBuildError = "live_probe_forbidden" | "execution_despite_block" | "observed_payer_mismatch" | "observed_host_mismatch" | "cross_domain_route";
export type ShadowBuildResult = { ok: true; record: ShadowTelemetryRecord } | { ok: false; error: ShadowBuildError };

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;
export const meteredValuation = (tokens: TokenUsage, prices: TokenPrices): MeteredValuation => ({
	kind: "token_priced_valuation",
	usd: round6((tokens.input * prices.input + tokens.output * prices.output + tokens.cacheRead * prices.cacheRead + tokens.cacheWrite * prices.cacheWrite) / 1e6),
	basis: "list_price_per_mtok",
	isInvoice: false,
	isCashOutOfPocket: false,
});

/**
 * Builds the passive shadow record for a plan and (optionally) what was observed when the existing path ran.
 * Refuses probes, executions of a blocked plan, executions on another payer/host than planned (a silent fallback),
 * and any route whose account the domain does not authorize.
 */
export const buildShadowTelemetryRecord = (registry: RoutingRegistry, plan: RoutePlan, observed?: ObservedExecution): ShadowBuildResult => {
	if (observed && observed.source !== "passive_observation") return { ok: false, error: "live_probe_forbidden" };
	if (observed && !plan.route) return { ok: false, error: "execution_despite_block" };
	if (observed?.payerId !== undefined && observed.payerId !== plan.effectivePayer) return { ok: false, error: "observed_payer_mismatch" };
	if (observed?.hostId !== undefined && observed.hostId !== plan.route?.hostId) return { ok: false, error: "observed_host_mismatch" };
	if (plan.route) {
		const domain = registry.domains.find((d) => d.domainId === plan.domainId);
		const acct = registry.accounts.find((a) => a.accountId === plan.route!.accountId);
		const ok = !!domain && !!acct && (acct.orgBoundary === domain.orgBoundary || (domain.crossBoundaryAuthorized ?? []).includes(acct.orgBoundary));
		if (!ok) return { ok: false, error: "cross_domain_route" };
	}
	const f = plan.funding;
	const bal = observed?.creditBalance;
	return {
		ok: true,
		record: {
			schema: "log.routing.shadow/1",
			mode: "shadow",
			liveProbe: false,
			crossDomain: false,
			at: observed?.at ?? "unknown",
			domainId: plan.domainId,
			role: plan.role,
			requested: { payerId: plan.requestedPayer, source: plan.requestedPayerSource },
			selected: plan.route,
			blockReason: plan.blockReason,
			credentialRef: f ? { authSlot: f.authSlot } : null,
			billingClass: f?.billingClass ?? null,
			usage: f?.usage ?? null,
			entitlement: f?.entitlement ?? { status: "unknown", apiAccess: false },
			effectiveThreadPayer: f?.effectiveThreadPayer ?? null,
			effectiveWorkerPayer: f?.effectiveWorkerPayer ?? null,
			fallbackUsed: plan.fallbackUsed,
			paidFallbackUsed: plan.paidFallbackUsed,
			tokens: observed?.tokens ?? "unknown",
			meteredValuation: observed?.tokens && observed.prices ? meteredValuation(observed.tokens, observed.prices) : "unknown",
			creditBalance: bal && bal.verified && Number.isFinite(bal.remainingUsd) ? { status: "verified", remainingUsd: bal.remainingUsd, observedAt: bal.observedAt } : (f?.creditBalance ?? { status: "unknown" }),
			hostId: plan.route?.hostId ?? null,
			latencyMs: observed?.latencyMs ?? "unknown",
			result: !observed?.result ? "not_observed" : !observed.result.verified ? "unverified" : observed.result.ok ? "verified_ok" : "verified_error",
		},
	};
};

export interface ShadowGateCriteria {
	domainId: string;
	routeId?: string;
	minRecords?: number;
	maxErrorRate?: number;
	requireVerifiedEntitlement?: boolean;
	maxPaidFallbacks?: number;
	/** Billing classes whose records must carry a verified credit balance. */
	requireKnownBalanceFor?: BillingClass[];
}

export type ShadowGateCheckId = "enough_records" | "passive_only" | "no_cross_domain" | "verified_results" | "error_rate" | "verified_entitlement" | "no_paid_fallback" | "credit_balance_known";

export interface ShadowGateResult {
	promote: boolean;
	recommendedMode: "shadow" | "active";
	checks: { id: ShadowGateCheckId; pass: boolean; detail: string }[];
	counts: { records: number; verifiedOk: number; verifiedError: number; unverified: number; paidFallbacks: number; blocked: number };
}

/**
 * What verified passive evidence a policy needs before moving from dry-run/shadow to active enforcement. Pure: it
 * only recommends; nothing is switched here.
 */
export const evaluateShadowEvidenceGate = (records: ShadowTelemetryRecord[], criteria: ShadowGateCriteria): ShadowGateResult => {
	const minRecords = criteria.minRecords ?? 20;
	const maxErrorRate = criteria.maxErrorRate ?? 0.05;
	const needVerifiedEnt = criteria.requireVerifiedEntitlement ?? true;
	const maxPaid = criteria.maxPaidFallbacks ?? 0;
	const balanceFor = criteria.requireKnownBalanceFor ?? CREDIT_CLASSES;
	const rs = records.filter((r) => r.domainId === criteria.domainId && (!criteria.routeId || r.selected?.routeId === criteria.routeId));
	const executed = rs.filter((r) => r.selected);
	const verifiedOk = executed.filter((r) => r.result === "verified_ok").length;
	const verifiedError = executed.filter((r) => r.result === "verified_error").length;
	const unverified = executed.length - verifiedOk - verifiedError;
	const paidFallbacks = rs.filter((r) => r.paidFallbackUsed).length;
	const errorRate = verifiedOk + verifiedError ? verifiedError / (verifiedOk + verifiedError) : 1;
	const unverifiedEnt = executed.filter((r) => r.entitlement.status !== "verified").length;
	const balanceMissing = executed.filter((r) => r.billingClass && balanceFor.includes(r.billingClass) && r.creditBalance.status !== "verified").length;
	const checks: ShadowGateResult["checks"] = [
		{ id: "enough_records", pass: executed.length >= minRecords, detail: `${executed.length}/${minRecords} executed records` },
		{ id: "passive_only", pass: rs.every((r) => r.liveProbe === false && r.mode === "shadow"), detail: "every record is passive shadow" },
		{ id: "no_cross_domain", pass: rs.every((r) => r.crossDomain === false), detail: "no cross-domain routes" },
		{ id: "verified_results", pass: executed.length > 0 && unverified === 0, detail: `${unverified} unverified or unobserved results` },
		{ id: "error_rate", pass: errorRate <= maxErrorRate, detail: `error rate ${round6(errorRate)} (max ${maxErrorRate})` },
		{ id: "verified_entitlement", pass: !needVerifiedEnt || unverifiedEnt === 0, detail: `${unverifiedEnt} records on unverified entitlement` },
		{ id: "no_paid_fallback", pass: paidFallbacks <= maxPaid, detail: `${paidFallbacks} paid fallbacks (max ${maxPaid})` },
		{ id: "credit_balance_known", pass: balanceMissing === 0, detail: `${balanceMissing} credit-funded records without a verified balance` },
	];
	const promote = checks.every((c) => c.pass);
	return { promote, recommendedMode: promote ? "active" : "shadow", checks, counts: { records: rs.length, verifiedOk, verifiedError, unverified, paidFallbacks, blocked: rs.length - executed.length } };
};

// ---------------------------------------------------------------------------------------------------------------
// Bridges from existing state
// ---------------------------------------------------------------------------------------------------------------

/** usage/quota.ts planStates() → QuotaPressureEntry map: a "capped …" plan is active pressure. */
export const quotaPressureFromPlanStates = (plans: Record<string, string | undefined>): Record<string, QuotaPressureEntry> => {
	const key: Record<string, string> = { claude: "anthropic", "ai-pro": "agy" };
	const out: Record<string, QuotaPressureEntry> = {};
	for (const id of Object.keys(plans).sort(cmp)) {
		const s = plans[id];
		if (key[id] && typeof s === "string" && s.startsWith("capped")) out[key[id]] = { reason: s };
	}
	return out;
};

const ACCOUNT_OF: Record<AnthropicAccount, string> = { ap: "work", personal: "personal" };

/**
 * Per-provider account selection from the existing settings. `threads.account` selects only the Anthropic slot
 * (pi's anthropic vs anthropic-personal): it never makes that account the payer for another provider's key, so
 * Google/NeonApi stays on whichever payer the registry binds. Workers select both their Claude Code and Gemini
 * worker accounts (`workers.account`).
 */
export const providerAccountsForSelection = (scope: RouteRole, account: AnthropicAccount): Record<string, string> =>
	scope === "thread" ? { anthropic: ACCOUNT_OF[account] } : { anthropic: ACCOUNT_OF[account], google: ACCOUNT_OF[account] };

// The existing slots, mapped declaratively from code constants. No config, auth.json or Keychain reads.
const THREAD_CAPS: Record<string, Capability[]> = {
	anthropic: ["chat", "codemode", "vision"],
	google: ["chat", "codemode", "vision"],
	openai: ["chat", "codemode", "vision"],
	agy: ["chat", "codemode"],
	[LOCAL_PROVIDER_ID]: ["chat"],
};
const THREAD_HARNESS: Record<string, HarnessKind> = { anthropic: "pi", google: "pi", openai: "pi", agy: "agy", [LOCAL_PROVIDER_ID]: "local" };
// Frontier models reached through a provider API (NeonApi direct, and Neon even via the agy CLI) need an API
// entitlement; Claude/GPT through pi on a plan sign-in need that provider's own plan.
const THREAD_ACCESS: Record<string, ModelAccess> = { anthropic: "native_plan", google: "api", openai: "native_plan", agy: "api", [LOCAL_PROVIDER_ID]: "local" };
const HARNESS_ID: Record<string, HarnessKind> = { "Claude Code": "claude-code" };
const workerHarness = (id: string): HarnessKind => (isGeminiWorkerModel(id) ? "pi" : (HARNESS_ID[WORKER_HARNESS] ?? WORKER_HARNESS));

export const buildDefaultRegistrySnapshot = (): RoutingRegistry => {
	const declared = (apiAccess: boolean): Entitlement => ({ status: "declared", apiAccess });
	const accounts: AccountEntry[] = [
		{ accountId: "work", principal: "work", orgBoundary: "work", kind: "org", anthropicAccount: "ap" },
		{ accountId: "personal", principal: "personal", orgBoundary: "personal", kind: "individual", anthropicAccount: "personal" },
		{ accountId: "local", principal: "this-host", orgBoundary: "local", kind: "host" },
		// GPT's sign-in has no declared owner; drivers.ts reads it at runtime. No domain authorizes it.
		{ accountId: "unassigned", principal: "unassigned", orgBoundary: "unassigned", kind: "individual" },
	];
	const payers: PayerEntry[] = [
		{ payerId: "work-sub", accountId: "work", billingClass: "native_subscription", provider: "anthropic", authSlot: "anthropic", entitlement: declared(false), harnesses: ["pi"], allowedDomains: ["work"] },
		{ payerId: "personal-sub", accountId: "personal", billingClass: "native_subscription", provider: "anthropic", authSlot: ANTHROPIC_PERSONAL_KEY, entitlement: declared(false), harnesses: ["pi"] },
		{ payerId: "work-api", accountId: "work", billingClass: "api_credits", provider: "google", authSlot: "google", entitlement: declared(true), harnesses: ["pi"], allowedDomains: ["work"] },
		// A consumer bundle: never assumed to include frontier API models (Neon included), whatever older notes say.
		{ payerId: "personal-bundle", accountId: "personal", billingClass: "bundled_subscription", provider: MODELS.Neon.provider, authSlot: "agy:pro", entitlement: { status: "unknown", apiAccess: false }, harnesses: ["agy"], quotaKey: "agy" },
		{ payerId: "unassigned-openai-sub", accountId: "unassigned", billingClass: "native_subscription", provider: "openai", authSlot: "openai", entitlement: { status: "unknown", apiAccess: false }, harnesses: ["pi"] },
		{ payerId: "local", accountId: "local", billingClass: "free_local", provider: LOCAL_PROVIDER_ID, authSlot: LOCAL_PROVIDER_ID, entitlement: { status: "verified", apiAccess: false } },
	];
	for (const acct of ["ap", "personal"] as const) {
		const accountId = ACCOUNT_OF[acct];
		const approved = acct === "ap" ? { allowedDomains: ["work"] } : {};
		payers.push(
			{ payerId: `${accountId}-worker-sub`, accountId, billingClass: "native_subscription", provider: "anthropic", authSlot: `claude-code:${acct}`, entitlement: declared(false), harnesses: ["claude-code"], ...approved },
			{ payerId: `${accountId}-worker-api`, accountId, billingClass: "api_credits", provider: "google", authSlot: `gemini-worker:${acct}`, entitlement: declared(true), harnesses: ["pi"], ...approved },
		);
	}

	const models: ModelEntry[] = (Object.keys(MODELS) as Array<keyof typeof MODELS>).map((alias) => {
		const ref = MODELS[alias];
		return { modelId: alias, alias, modelRef: { ...ref }, harness: THREAD_HARNESS[ref.provider] ?? ref.provider, access: THREAD_ACCESS[ref.provider] ?? "api", capabilities: [...(THREAD_CAPS[ref.provider] ?? ["chat"])] };
	});
	models.push({ modelId: "Local", alias: "Local", modelRef: { provider: LOCAL_PROVIDER_ID, modelId: "local" }, harness: "local", access: "local", capabilities: ["chat"] });
	for (const w of WORKER_MODELS) {
		const gemini = w.provider === "gemini";
		models.push({
			modelId: `worker:${w.id}`,
			workerId: w.id,
			modelRef: gemini ? { provider: "google", modelId: geminiWorkerModelId(w.id) } : { provider: "anthropic", modelId: w.id },
			harness: workerHarness(w.id),
			access: gemini ? "api" : "native_plan",
			capabilities: gemini ? ["worker", "codemode"] : ["worker", "codemode", "vision"],
		});
	}

	const hosts: HostEntry[] = [
		{ hostId: "local", locality: "local" },
		{ hostId: "contained", locality: "contained", capabilities: ["contained"] },
		{ hostId: "remote-rex", locality: "remote_rex" },
		{ hostId: "cloud", locality: "cloud" },
	];

	const routes: RouteEntry[] = [];
	const chatPayer = (provider: string, accountId: string) => payers.find((p) => p.provider === provider && p.accountId === accountId && !p.payerId.includes("worker"));
	for (const m of models.filter((x) => !x.workerId)) {
		const p = m.modelRef.provider;
		const owners = p === "anthropic" ? ["work", "personal"] : p === "google" ? ["work"] : p === "agy" ? ["personal"] : p === "openai" ? ["unassigned"] : ["local"];
		for (const owner of owners) {
			const payer = chatPayer(p, owner);
			if (payer) routes.push({ routeId: `${m.modelId}:${owner}`, modelId: m.modelId, payerId: payer.payerId, hostIds: ["local"] });
		}
	}
	for (const m of models.filter((x) => x.workerId)) {
		for (const acct of ["ap", "personal"] as const) {
			const accountId = ACCOUNT_OF[acct];
			const payerId = `${accountId}-worker-${m.modelRef.provider === "google" ? "api" : "sub"}`;
			routes.push({ routeId: `${m.modelId}:${accountId}`, modelId: m.modelId, payerId, hostIds: ["contained", "local", "remote-rex"] });
		}
	}

	// Neon/Opus first, as today's defaults; Fable and Local after; never alphabetical by accident.
	const preferred: Record<"work" | "personal", string[]> = {
		work: ["NeonApi:work", "Opus:work", "Fable:work", "worker:sonnet:work", "worker:opus:work", "Local:local"],
		personal: ["Neon:personal", "Opus:personal", "Fable:personal", "worker:sonnet:personal", "worker:opus:personal", "Local:local"],
	};
	const domainFor = (boundary: "work" | "personal"): DomainPolicy => {
		const own = payers.filter((p) => p.accountId === boundary);
		const ordered = [...own.filter((p) => p.billingClass !== "paid_overage"), ...own.filter((p) => p.billingClass === "paid_overage")].map((p) => p.payerId);
		return {
			domainId: boundary,
			orgBoundary: boundary,
			sensitivity: boundary === "work" ? "confidential" : "internal",
			allowedAccounts: [boundary, "local"],
			allowedPayers: [...ordered, "local"],
			allowPaidFallback: false,
			crossBoundaryAuthorized: ["local"],
			preferredRoutes: preferred[boundary],
		};
	};

	return { version: 2, accounts, payers, models, hosts, routes, domains: [domainFor("work"), domainFor("personal")] };
};
export const registryFromExistingSlots = buildDefaultRegistrySnapshot;

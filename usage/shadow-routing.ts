// Shadow-only account routing projection, scoped Rex worker auth provenance, strict zero-cost conservatism,
// and shadow launch-reservation accounting for Usage.
// Strictly passive and read-only: distinguishes plan-included allowance vs owner-enabled paid continuation,
// credit-funded API valuation vs prepaid/postpaid/auto-reload and unverified balances (Tier 3 != credit balance,
// Enterprise Helium seat != API entitlement), actual net cash, and unknown/stale provenance without ever switching
// live models, mutating failover, changing provider settings, or issuing paid probes.
import {
	buildDefaultRegistrySnapshot,
	buildShadowTelemetryRecord,
	evaluateShadowEvidenceGate,
	guardFailoverChain,
	planRoute,
	providerAccountHealthKey,
	providerAccountsForSelection,
	quotaPressureFromPlanStates,
	type BillingClass,
	type CreditBalance,
	type CreditBalanceObservation,
	type Entitlement,
	type EntitlementStatus,
	type FailoverChainGuard,
	type RoutePlan,
	type RouteRole,
	type RoutingRegistry,
	type RuntimeState,
	type ShadowGateResult,
	type ShadowTelemetryRecord,
	type TokenUsage,
} from "../harness/account-routing.ts";
import type { ProviderHealthEntry } from "../harness/failover.ts";
import type { AnthropicAccount } from "../harness/models.ts";
import { ancestorsOf, type WorkspaceTree } from "../server/activity.ts";
import { conf } from "../server/config.ts";
import { logHome } from "../server/home.ts";

export type FundingCategory = "plan_included" | "credit_funded" | "net_cash" | "unknown";
export type DomainId = "work" | "personal";
export type BalanceState = CreditBalance | { status: "not_applicable" };
export type TriStateFlag = "off" | "on" | "unknown";
export type BillingMode = "prepaid" | "postpaid" | "unknown";
export type AuthFreshness = "fresh" | "stale" | "unknown";
export type AuthProvenanceKind = "claude_code_auth_status" | "sdk_api_project_gateway" | "unverified";
export type ShadowDecision = "allow_zero_cash" | "allow_shadow_metered" | "hold";

/** Typical provider spend/quota metering delay (~10 min) that makes Log-side launch reservation necessary. */
export const PROVIDER_BILLING_LAG_MS = 10 * 60_000;
export const DEFAULT_AUTH_STALE_AFTER_MS = 30 * 60_000;
export const LAUNCH_RESERVATION_NOTE =
	"Provider spend/quota caps lag ~10 minutes behind execution, so concurrent launches can overshoot allowance or credits before provider metering catches up. Zero-overage guarantees require a Log-side launch reservation and concurrency cap (modeled in shadow only; never enforces live throttling).";

export interface AuthScope {
	serviceUser: string;
	hostId: string;
	launchEnv: "rex_worker" | "contained_worker" | "launchd_service" | "local_daemon";
}

/** Sanitized read-only metadata from `claude auth status` only (zero keys, tokens, emails, or app sign-in state). */
export interface ClaudeAuthStatusMeta {
	authMethod: string;
	apiProvider: string;
	subscriptionType: string;
	planTier: string;
}

/** Authorized SDK/API project or gateway path provenance (never secrets/keys). */
export interface SdkApiPathMeta {
	provider: string;
	projectPath: string;
	gatewayPath?: string;
	billingMode: BillingMode;
	tierLabel?: string;
	enterpriseSeatOnly?: boolean;
}

export interface WorkerAuthProvenance {
	scope: AuthScope;
	kind: AuthProvenanceKind;
	claudeAuth?: ClaudeAuthStatusMeta;
	sdkApi?: SdkApiPathMeta;
	checkedAt: number | null;
	staleAfterMs: number;
}

export interface PayerFundingInput {
	id: string;
	provider?: string;
	billingClass?: BillingClass | "unknown";
	usd: number;
	overageActive?: boolean;
	paidContinuation?: TriStateFlag;
	autoReload?: TriStateFlag;
	billingMode?: BillingMode;
	tierLabel?: string;
	enterpriseSeatOnly?: boolean;
	entitlementVerified?: boolean;
	creditBalance?: CreditBalanceObservation;
	authProvenance?: WorkerAuthProvenance;
	now?: number;
	cacheReadUsd?: number;
	cacheWriteUsd?: number | "unknown";
}

export interface PayerFundingClassification {
	fundingCategory: FundingCategory;
	billingClass: BillingClass | "unknown";
	entitlementStatus: EntitlementStatus;
	planAllowanceEquivUsd: number;
	creditFundedValuationUsd: number;
	netCashUsd: number | "unknown";
	zeroCashGuaranteed: boolean;
	holdReason: string | null;
	paidContinuation: TriStateFlag;
	autoReload: TriStateFlag;
	billingMode: BillingMode;
	creditBalance: BalanceState;
	authFreshness: AuthFreshness;
	authProvenance: WorkerAuthProvenance | null;
	overageActive: boolean;
}

export interface FundingSummary {
	planIncludedUsd: number;
	creditFundedValuationUsd: number;
	netCashUsd: number | "unknown";
	knownNetCashUsd: number;
	unknownValuationUsd: number;
	unknownBalanceCount: number;
	unverifiedZeroCashCount: number;
	overageActive: boolean;
	cacheCost: {
		cacheReadUsd: number;
		cacheWriteUsd: number | "unknown";
		knownCacheWriteUsd: number;
		unknownCacheWriteRows: number;
	};
}

export interface ShadowDomainConfig {
	mode: "off" | "shadow";
	defaultDomain: DomainId;
	workRooms: readonly number[];
	personalRooms: readonly number[];
	workThreads: readonly number[];
	personalThreads: readonly number[];
}

export interface DomainResolution {
	threadId: number;
	domainId: DomainId;
	source: "thread_override" | "room_override" | "default";
	matchedRoomId: number | null;
	conflict: boolean;
}

export interface ShadowRouteSummary {
	domainId: DomainId;
	role: RouteRole;
	surface: "threads" | "workers" | "nightly";
	requestedModel: string;
	ok: boolean;
	decision: ShadowDecision;
	zeroCashGuaranteed: boolean;
	holdReason: string | null;
	routeId: string | null;
	requestedPayer: string | null;
	effectivePayer: string | null;
	billingClass: BillingClass | null;
	fundingCategory: FundingCategory;
	entitlementStatus: EntitlementStatus;
	paidContinuation: TriStateFlag;
	autoReload: TriStateFlag;
	billingMode: BillingMode;
	creditBalance: BalanceState;
	authFreshness: AuthFreshness;
	authProvenance: WorkerAuthProvenance | null;
	fallbackUsed: boolean;
	paidFallbackUsed: boolean;
	blockReason: RoutePlan["blockReason"];
	blockCodes: RoutePlan["blockCodes"];
}

export interface ShadowFailoverSummary {
	switchAll: boolean;
	chain: string[];
	allowedHops: number;
	totalHops: number;
	selectedModel: string | null;
	hops: {
		index: number;
		modelId: string;
		role: "primary" | "fallback";
		allowed: boolean;
		codes: string[];
	}[];
}

export interface ShadowGateSummary {
	domainId: DomainId;
	promote: boolean;
	recommendedMode: "shadow" | "active";
	records: number;
	unmetChecks: string[];
}

export interface ShadowLaunchReservationInput {
	maxConcurrentLaunches: number;
	inFlightLaunches: number;
	reservedUsd: number;
	estimatedLaunchWorstCaseUsd: number;
	verifiedRemainingBudgetUsd: number | "unknown";
	providerBillingLagMs?: number;
	unsettledLagExposureUsd?: number;
}

export type LaunchReservationHoldReason =
	| "concurrency_cap_reached"
	| "budget_unknown"
	| "lag_adjusted_headroom_insufficient";

export interface ShadowLaunchReservation {
	mode: "shadow";
	enforced: false;
	providerBillingLagMs: number;
	maxConcurrentLaunches: number;
	inFlightLaunches: number;
	availableConcurrencySlots: number;
	reservedUsd: number;
	unsettledLagExposureUsd: number;
	estimatedLaunchWorstCaseUsd: number;
	projectedExposureUsd: number;
	remainingAfterReservationUsd: number | "unknown";
	shadowDecision: "would_admit" | "would_hold";
	holdReasons: LaunchReservationHoldReason[];
	rationale: string;
}

export interface ShadowRoutingSnapshot {
	schema: "log.usage.routing-shadow/1";
	mode: "off" | "shadow";
	liveSwitchingEnabled: false;
	liveProbesEnabled: false;
	autoFallbackMutated: false;
	at: number;
	config: ShadowDomainConfig & {
		threadsModel: string;
		threadsAccount: AnthropicAccount;
		workersModel: string;
		workersAccount: AnthropicAccount;
		nightlyModel: string;
		nightlyAccount: AnthropicAccount;
		backupAll: boolean;
		backupChain: string[];
	};
	resolvedThread: DomainResolution | null;
	plans: ShadowRouteSummary[];
	failoverGuard: ShadowFailoverSummary;
	evidenceGate: ShadowGateSummary[];
	launchReservation: ShadowLaunchReservation;
	recordsCount: number;
}

export interface ObservedPayerRow {
	id: string;
	usd: number;
	turns: number;
	tokens: TokenUsage;
	fundingCategory: FundingCategory;
	billingClass: BillingClass | "unknown";
	entitlementStatus: EntitlementStatus;
	netCashUsd: number | "unknown";
	zeroCashGuaranteed: boolean;
	holdReason: string | null;
	paidContinuation: TriStateFlag;
	autoReload: TriStateFlag;
	billingMode: BillingMode;
	creditBalance: BalanceState;
	authFreshness: AuthFreshness;
	authProvenance: WorkerAuthProvenance | null;
	overageActive: boolean;
	cacheReadUsd: number;
	cacheWriteUsd: number | "unknown";
}

const round2 = (x: number) => Math.round(x * 100) / 100;
const round4 = (x: number) => Math.round(x * 10_000) / 10_000;

const cleanText = (v: unknown, fallback = "unknown"): string =>
	typeof v === "string" && v.trim() ? v.trim().slice(0, 64) : fallback;

/**
 * Allowlist sanitizer for read-only `claude auth status` JSON output: retains only non-secret provenance
 * metadata (`authMethod`, `apiProvider`, `subscriptionType`, `planTier`) scoped to service-user/host/launch-env.
 * Strips tokens, keys, emails, org IDs, and interactive app sign-in fields.
 */
export const sanitizeClaudeAuthStatus = (
	raw: Record<string, unknown>,
	scope: AuthScope,
	checkedAt: number | null,
	staleAfterMs = DEFAULT_AUTH_STALE_AFTER_MS,
): WorkerAuthProvenance => ({
	scope: {
		serviceUser: cleanText(scope.serviceUser),
		hostId: cleanText(scope.hostId),
		launchEnv: scope.launchEnv,
	},
	kind: "claude_code_auth_status",
	claudeAuth: {
		authMethod: cleanText(raw.authMethod),
		apiProvider: cleanText(raw.apiProvider),
		subscriptionType: cleanText(raw.subscriptionType),
		planTier: cleanText(raw.planTier),
	},
	checkedAt: typeof checkedAt === "number" && Number.isFinite(checkedAt) ? checkedAt : null,
	staleAfterMs: Number.isFinite(staleAfterMs) && staleAfterMs > 0 ? staleAfterMs : DEFAULT_AUTH_STALE_AFTER_MS,
});

/** Records scoped SDK/API project or gateway path provenance without any secret material. */
export const buildSdkApiProvenance = (
	meta: SdkApiPathMeta,
	scope: AuthScope,
	checkedAt: number | null,
	staleAfterMs = DEFAULT_AUTH_STALE_AFTER_MS,
): WorkerAuthProvenance => ({
	scope: {
		serviceUser: cleanText(scope.serviceUser),
		hostId: cleanText(scope.hostId),
		launchEnv: scope.launchEnv,
	},
	kind: "sdk_api_project_gateway",
	sdkApi: {
		provider: cleanText(meta.provider),
		projectPath: cleanText(meta.projectPath),
		...(meta.gatewayPath ? { gatewayPath: cleanText(meta.gatewayPath) } : {}),
		billingMode: meta.billingMode,
		...(meta.tierLabel ? { tierLabel: cleanText(meta.tierLabel) } : {}),
		...(meta.enterpriseSeatOnly !== undefined ? { enterpriseSeatOnly: Boolean(meta.enterpriseSeatOnly) } : {}),
	},
	checkedAt: typeof checkedAt === "number" && Number.isFinite(checkedAt) ? checkedAt : null,
	staleAfterMs: Number.isFinite(staleAfterMs) && staleAfterMs > 0 ? staleAfterMs : DEFAULT_AUTH_STALE_AFTER_MS,
});

/** Evaluates auth provenance freshness against `now`. Missing/invalid timestamps are always `"unknown"`. */
export const evaluateAuthFreshness = (prov: WorkerAuthProvenance | null | undefined, now = Date.now()): AuthFreshness => {
	if (!prov || prov.kind === "unverified" || prov.checkedAt === null || !Number.isFinite(prov.checkedAt)) return "unknown";
	if (!Number.isFinite(prov.staleAfterMs) || prov.staleAfterMs <= 0) return "unknown";
	const age = now - prov.checkedAt;
	if (age < 0 || age > prov.staleAfterMs) return "stale";
	return "fresh";
};

const verifiedBalance = (obs?: CreditBalanceObservation): CreditBalance =>
	obs && obs.verified && Number.isFinite(obs.remainingUsd)
		? { status: "verified", remainingUsd: round4(obs.remainingUsd), observedAt: obs.observedAt }
		: { status: "unknown" };

export const fundingCategoryForBillingClass = (
	billingClass: BillingClass | "unknown" | null,
	entitlementStatus: EntitlementStatus,
	overageOrPaidContinuation = false,
): FundingCategory => {
	if (!billingClass || billingClass === "unknown") return "unknown";
	if (billingClass === "paid_overage") return "net_cash";
	if (billingClass === "api_credits") return "credit_funded";
	if (billingClass === "free_local" || billingClass === "free_tier") return "plan_included";
	if (billingClass === "bundled_subscription") return entitlementStatus === "unknown" ? "unknown" : "plan_included";
	if (billingClass === "native_subscription") {
		if (entitlementStatus === "unknown") return "unknown";
		return overageOrPaidContinuation ? "net_cash" : "plan_included";
	}
	return "unknown";
};

const inferBillingClass = (id: string, provider?: string): { billingClass: BillingClass | "unknown"; defaultEntitlement: EntitlementStatus } => {
	if (id.startsWith("anthropic-threads") || id.startsWith("anthropic-cc") || provider === "anthropic") {
		return { billingClass: "native_subscription", defaultEntitlement: "declared" };
	}
	if (id.startsWith("google-") || id === "agy-key" || provider === "google") {
		return { billingClass: "api_credits", defaultEntitlement: "declared" };
	}
	if (id === "agy-pro" || provider === "agy") {
		return { billingClass: "bundled_subscription", defaultEntitlement: "unknown" };
	}
	if (id === "openai" || provider === "openai") {
		return { billingClass: "native_subscription", defaultEntitlement: "unknown" };
	}
	if (id === "local" || provider === "local") {
		return { billingClass: "free_local", defaultEntitlement: "verified" };
	}
	return { billingClass: "unknown", defaultEntitlement: "unknown" };
};

/**
 * Classifies one Usage payer bucket into the four-way funding taxonomy under strict zero-cost conservatism:
 * - Unverified cases NEVER promise `$0` cash.
 * - Plan-included rows only assert `$0` expected cash when entitlement is verified, scoped auth provenance is fresh,
 *   `paidContinuation === "off"`, and no provider overage is active.
 * - Gemini Enterprise Helium seat access is NOT API entitlement, and Gemini Tier 3 is NOT a credit balance.
 * - Credit-funded API rows only assert `$0` cash when prepaid, `autoReload === "off"`, fresh scoped SDK/API
 *   provenance, verified entitlement, and verified positive credit balance all hold.
 */
export const classifyPayerFunding = (input: PayerFundingInput): PayerFundingClassification => {
	const usd = Number.isFinite(input.usd) ? round4(Math.max(0, input.usd)) : 0;
	const now = input.now ?? Date.now();
	const prov = input.authProvenance ?? null;
	const authFreshness = evaluateAuthFreshness(prov, now);
	const inferred = inferBillingClass(input.id, input.provider);
	const billingClass = input.billingClass ?? inferred.billingClass;
	const enterpriseSeatOnly = Boolean(input.enterpriseSeatOnly ?? prov?.sdkApi?.enterpriseSeatOnly);
	const paidContinuation: TriStateFlag = input.paidContinuation ?? "unknown";
	const autoReload: TriStateFlag = input.autoReload ?? "unknown";
	const billingMode: BillingMode = input.billingMode ?? prov?.sdkApi?.billingMode ?? "unknown";

	// Explicit invariant: Gemini Enterprise Helium seat access != API entitlement.
	if (enterpriseSeatOnly) {
		return {
			fundingCategory: "unknown",
			billingClass,
			entitlementStatus: "unknown",
			planAllowanceEquivUsd: 0,
			creditFundedValuationUsd: 0,
			netCashUsd: "unknown",
			zeroCashGuaranteed: false,
			holdReason: "enterprise_seat_not_api_entitlement",
			paidContinuation,
			autoReload,
			billingMode,
			creditBalance: { status: "unknown" },
			authFreshness,
			authProvenance: prov,
			overageActive: false,
		};
	}

	const entitlementStatus: EntitlementStatus =
		billingClass === "bundled_subscription" || billingClass === "unknown"
			? "unknown"
			: input.entitlementVerified
				? "verified"
				: inferred.defaultEntitlement;
	const overageActive = Boolean(input.overageActive && billingClass === "native_subscription");
	const paidContinuationOn = billingClass === "native_subscription" && paidContinuation === "on";
	const fundingCategory = fundingCategoryForBillingClass(billingClass, entitlementStatus, overageActive || paidContinuationOn);

	if (billingClass === "free_local") {
		return {
			fundingCategory: "plan_included",
			billingClass,
			entitlementStatus: "verified",
			planAllowanceEquivUsd: usd,
			creditFundedValuationUsd: 0,
			netCashUsd: 0,
			zeroCashGuaranteed: true,
			holdReason: null,
			paidContinuation: "off",
			autoReload: "off",
			billingMode: "prepaid",
			creditBalance: { status: "not_applicable" },
			authFreshness,
			authProvenance: prov,
			overageActive: false,
		};
	}

	if (fundingCategory === "plan_included") {
		let holdReason: string | null = null;
		if (paidContinuation !== "off") holdReason = "paid_continuation_unknown";
		else if (authFreshness === "stale") holdReason = "auth_stale";
		else if (authFreshness === "unknown") holdReason = "auth_unverified";
		else if (entitlementStatus !== "verified") holdReason = "entitlement_unverified";

		const zeroCashGuaranteed = holdReason === null;
		return {
			fundingCategory,
			billingClass,
			entitlementStatus,
			planAllowanceEquivUsd: usd,
			creditFundedValuationUsd: 0,
			netCashUsd: zeroCashGuaranteed ? 0 : "unknown",
			zeroCashGuaranteed,
			holdReason,
			paidContinuation,
			autoReload,
			billingMode,
			creditBalance: zeroCashGuaranteed ? { status: "not_applicable" } : { status: "unknown" },
			authFreshness,
			authProvenance: prov,
			overageActive: false,
		};
	}

	if (fundingCategory === "credit_funded") {
		// Explicit invariant: tierLabel (e.g. Gemini Tier 3) NEVER counts as a verified credit balance.
		const creditBalance = verifiedBalance(input.creditBalance);
		let holdReason: string | null = null;
		if (creditBalance.status !== "verified") holdReason = "credit_balance_unknown";
		else if (creditBalance.remainingUsd <= 0) holdReason = "credit_balance_exhausted";
		else if (billingMode === "postpaid") holdReason = "postpaid_billing";
		else if (billingMode !== "prepaid") holdReason = "billing_mode_unknown";
		else if (autoReload === "on") holdReason = "auto_reload_on";
		else if (autoReload !== "off") holdReason = "auto_reload_unverified";
		else if (authFreshness === "stale") holdReason = "auth_stale";
		else if (authFreshness === "unknown") holdReason = "auth_unverified";
		else if (entitlementStatus !== "verified") holdReason = "entitlement_unverified";

		const zeroCashGuaranteed = holdReason === null;
		return {
			fundingCategory,
			billingClass,
			entitlementStatus,
			planAllowanceEquivUsd: 0,
			creditFundedValuationUsd: usd,
			netCashUsd: zeroCashGuaranteed ? 0 : "unknown",
			zeroCashGuaranteed,
			holdReason,
			paidContinuation,
			autoReload,
			billingMode,
			creditBalance,
			authFreshness,
			authProvenance: prov,
			overageActive: false,
		};
	}

	if (fundingCategory === "net_cash") {
		if (billingClass === "paid_overage") {
			return {
				fundingCategory,
				billingClass,
				entitlementStatus,
				planAllowanceEquivUsd: 0,
				creditFundedValuationUsd: 0,
				netCashUsd: usd,
				zeroCashGuaranteed: false,
				holdReason: "paid_overage",
				paidContinuation,
				autoReload,
				billingMode,
				creditBalance: input.creditBalance ? verifiedBalance(input.creditBalance) : { status: "not_applicable" },
				authFreshness,
				authProvenance: prov,
				overageActive: true,
			};
		}
		// Subscription with active overage or owner-enabled paid continuation: cannot promise $0 or guess exact split.
		return {
			fundingCategory,
			billingClass,
			entitlementStatus,
			planAllowanceEquivUsd: usd,
			creditFundedValuationUsd: 0,
			netCashUsd: "unknown",
			zeroCashGuaranteed: false,
			holdReason: overageActive ? "overage_active" : "paid_continuation_on",
			paidContinuation,
			autoReload,
			billingMode,
			creditBalance: { status: "unknown" },
			authFreshness,
			authProvenance: prov,
			overageActive,
		};
	}

	return {
		fundingCategory: "unknown",
		billingClass,
		entitlementStatus: "unknown",
		planAllowanceEquivUsd: 0,
		creditFundedValuationUsd: 0,
		netCashUsd: "unknown",
		zeroCashGuaranteed: false,
		holdReason: "billing_unverified",
		paidContinuation,
		autoReload,
		billingMode,
		creditBalance: { status: "unknown" },
		authFreshness,
		authProvenance: prov,
		overageActive: false,
	};
};

/**
 * Rolls up per-payer classifications into day-level totals that keep plan-included allowance, credit-funded API
 * valuation, actual net cash, unknown balances, and measured vs unknown cache writes strictly separated.
 */
export const summarizeFunding = (rows: readonly ObservedPayerRow[]): FundingSummary => {
	let planIncludedUsd = 0;
	let creditFundedValuationUsd = 0;
	let knownNetCashUsd = 0;
	let unknownValuationUsd = 0;
	let unknownBalanceCount = 0;
	let unverifiedZeroCashCount = 0;
	let anyUnknownCash = false;
	let overageActive = false;
	let cacheReadUsd = 0;
	let knownCacheWriteUsd = 0;
	let unknownCacheWriteRows = 0;

	for (const r of rows) {
		if (r.overageActive) overageActive = true;
		if (r.fundingCategory === "plan_included") planIncludedUsd += r.usd;
		else if (r.fundingCategory === "credit_funded") creditFundedValuationUsd += r.usd;
		else if (r.fundingCategory === "unknown") unknownValuationUsd += r.usd;
		else if (r.fundingCategory === "net_cash" && r.billingClass === "native_subscription") planIncludedUsd += r.usd;

		if (r.netCashUsd === "unknown") anyUnknownCash = true;
		else knownNetCashUsd += r.netCashUsd;

		if (r.creditBalance.status === "unknown" || r.fundingCategory === "unknown") unknownBalanceCount++;
		if (!r.zeroCashGuaranteed) unverifiedZeroCashCount++;

		cacheReadUsd += r.cacheReadUsd;
		if (r.cacheWriteUsd === "unknown") unknownCacheWriteRows++;
		else knownCacheWriteUsd += r.cacheWriteUsd;
	}

	return {
		planIncludedUsd: round2(planIncludedUsd),
		creditFundedValuationUsd: round2(creditFundedValuationUsd),
		netCashUsd: anyUnknownCash ? "unknown" : round2(knownNetCashUsd),
		knownNetCashUsd: round2(knownNetCashUsd),
		unknownValuationUsd: round2(unknownValuationUsd),
		unknownBalanceCount,
		unverifiedZeroCashCount,
		overageActive,
		cacheCost: {
			cacheReadUsd: round2(cacheReadUsd),
			cacheWriteUsd: unknownCacheWriteRows > 0 ? "unknown" : round2(knownCacheWriteUsd),
			knownCacheWriteUsd: round2(knownCacheWriteUsd),
			unknownCacheWriteRows,
		},
	};
};

/**
 * Shadow-only model of Log-side launch reservation and concurrency capping.
 * Provider spend/quota caps lag ~10 minutes behind execution, so concurrent launches can overshoot remaining
 * allowance or prepaid credits unless Log reserves worst-case exposure locally before spawn.
 * Strictly observational (`mode: "shadow"`, `enforced: false`): never blocks or throttles live launches.
 */
export const evaluateLaunchReservation = (input: ShadowLaunchReservationInput): ShadowLaunchReservation => {
	const maxConcurrentLaunches = Math.max(0, Math.trunc(input.maxConcurrentLaunches));
	const inFlightLaunches = Math.max(0, Math.trunc(input.inFlightLaunches));
	const availableConcurrencySlots = Math.max(0, maxConcurrentLaunches - inFlightLaunches);
	const reservedUsd = round4(Math.max(0, input.reservedUsd));
	const unsettledLagExposureUsd = round4(Math.max(0, input.unsettledLagExposureUsd ?? 0));
	const estimatedLaunchWorstCaseUsd = round4(Math.max(0, input.estimatedLaunchWorstCaseUsd));
	const providerBillingLagMs =
		typeof input.providerBillingLagMs === "number" && Number.isFinite(input.providerBillingLagMs) && input.providerBillingLagMs > 0
			? input.providerBillingLagMs
			: PROVIDER_BILLING_LAG_MS;
	const projectedExposureUsd = round4(reservedUsd + unsettledLagExposureUsd + estimatedLaunchWorstCaseUsd);
	const holdReasons: LaunchReservationHoldReason[] = [];

	if (availableConcurrencySlots <= 0) holdReasons.push("concurrency_cap_reached");

	let remainingAfterReservationUsd: number | "unknown" = "unknown";
	if (input.verifiedRemainingBudgetUsd === "unknown" || !Number.isFinite(input.verifiedRemainingBudgetUsd)) {
		holdReasons.push("budget_unknown");
	} else {
		remainingAfterReservationUsd = round4(input.verifiedRemainingBudgetUsd - projectedExposureUsd);
		if (remainingAfterReservationUsd < 0) holdReasons.push("lag_adjusted_headroom_insufficient");
	}

	return {
		mode: "shadow",
		enforced: false,
		providerBillingLagMs,
		maxConcurrentLaunches,
		inFlightLaunches,
		availableConcurrencySlots,
		reservedUsd,
		unsettledLagExposureUsd,
		estimatedLaunchWorstCaseUsd,
		projectedExposureUsd,
		remainingAfterReservationUsd,
		shadowDecision: holdReasons.length === 0 ? "would_admit" : "would_hold",
		holdReasons,
		rationale: LAUNCH_RESERVATION_NOTE,
	};
};

/** Reads the declarative shadow-only routing domain config from Log = f(config). */
export const readShadowDomainConfig = (home = logHome()): ShadowDomainConfig => ({
	mode: conf("routing.mode", home) === "off" ? "off" : "shadow",
	defaultDomain: conf("routing.defaultDomain", home) === "work" ? "work" : "personal",
	workRooms: conf("routing.workRooms", home),
	personalRooms: conf("routing.personalRooms", home),
	workThreads: conf("routing.workThreads", home),
	personalThreads: conf("routing.personalThreads", home),
});

/**
 * Resolves a thread's routing domain from Log = f(config) overrides:
 *   1. Thread override (routing.workThreads / routing.personalThreads)
 *   2. Nearest ancestor room override (routing.workRooms / routing.personalRooms)
 *   3. Fallback default (routing.defaultDomain)
 * If both work and personal list the same thread or same ancestor room, falls back conservatively to "personal"
 * with `conflict: true` rather than silently widening into an org boundary.
 */
export const resolveThreadDomain = (
	threadId: number,
	cfg: ShadowDomainConfig,
	tree?: WorkspaceTree,
): DomainResolution => {
	const inWorkThread = cfg.workThreads.includes(threadId);
	const inPersonalThread = cfg.personalThreads.includes(threadId);
	if (inWorkThread && inPersonalThread) {
		return { threadId, domainId: "personal", source: "thread_override", matchedRoomId: null, conflict: true };
	}
	if (inWorkThread) return { threadId, domainId: "work", source: "thread_override", matchedRoomId: null, conflict: false };
	if (inPersonalThread) return { threadId, domainId: "personal", source: "thread_override", matchedRoomId: null, conflict: false };

	if (tree && (cfg.workRooms.length || cfg.personalRooms.length)) {
		const workSet = new Set(cfg.workRooms);
		const personalSet = new Set(cfg.personalRooms);
		for (const anc of ancestorsOf(threadId, tree)) {
			const inWork = workSet.has(anc);
			const inPersonal = personalSet.has(anc);
			if (inWork && inPersonal) {
				return { threadId, domainId: "personal", source: "room_override", matchedRoomId: anc, conflict: true };
			}
			if (inWork) return { threadId, domainId: "work", source: "room_override", matchedRoomId: anc, conflict: false };
			if (inPersonal) return { threadId, domainId: "personal", source: "room_override", matchedRoomId: anc, conflict: false };
		}
	}

	return { threadId, domainId: cfg.defaultDomain, source: "default", matchedRoomId: null, conflict: false };
};

export interface PayerPolicyState {
	paidContinuation?: TriStateFlag;
	autoReload?: TriStateFlag;
	billingMode?: BillingMode;
	tierLabel?: string;
	enterpriseSeatOnly?: boolean;
	authProvenance?: WorkerAuthProvenance;
}

const summarizePlan = (
	domainId: DomainId,
	surface: "threads" | "workers" | "nightly",
	requestedModel: string,
	plan: RoutePlan,
	overageActive: boolean,
	payerPolicies: Record<string, PayerPolicyState> | undefined,
	now: number,
): ShadowRouteSummary => {
	const payerId = plan.effectivePayer ?? plan.requestedPayer;
	const policy = payerId ? payerPolicies?.[payerId] : undefined;
	const prov = policy?.authProvenance ?? null;
	const authFreshness = evaluateAuthFreshness(prov, now);
	const billingClass = plan.funding?.billingClass ?? null;
	const entitlementStatus: EntitlementStatus = plan.funding?.entitlement.status ?? "unknown";
	const creditObs =
		plan.funding?.creditBalance.status === "verified"
			? { remainingUsd: plan.funding.creditBalance.remainingUsd, verified: true, observedAt: plan.funding.creditBalance.observedAt }
			: undefined;

	if (!plan.ok || !plan.route) {
		const onlyCrossBoundary =
			domainId === "personal" &&
			plan.candidates.some((c) => c.modelId === requestedModel && c.accountId === "work" && c.rejections.some((r) => r.code === "cross_boundary" || r.code === "account_not_allowed" || r.code === "payer_domain_restricted"));
		return {
			domainId,
			role: plan.role,
			surface,
			requestedModel,
			ok: false,
			decision: "hold",
			zeroCashGuaranteed: false,
			holdReason: onlyCrossBoundary ? "no_personal_candidate_work_only" : (plan.blockReason ?? "no_viable_candidate"),
			routeId: null,
			requestedPayer: plan.requestedPayer,
			effectivePayer: null,
			billingClass,
			fundingCategory: "unknown",
			entitlementStatus,
			paidContinuation: policy?.paidContinuation ?? "unknown",
			autoReload: policy?.autoReload ?? "unknown",
			billingMode: policy?.billingMode ?? prov?.sdkApi?.billingMode ?? "unknown",
			creditBalance: { status: "unknown" },
			authFreshness,
			authProvenance: prov,
			fallbackUsed: plan.fallbackUsed,
			paidFallbackUsed: plan.paidFallbackUsed,
			blockReason: plan.blockReason,
			blockCodes: plan.blockCodes,
		};
	}

	const funding = classifyPayerFunding({
		id: payerId ?? plan.route.routeId,
		billingClass: billingClass ?? "unknown",
		usd: 0,
		overageActive: overageActive && billingClass === "native_subscription",
		paidContinuation: policy?.paidContinuation,
		autoReload: policy?.autoReload,
		billingMode: policy?.billingMode,
		tierLabel: policy?.tierLabel,
		enterpriseSeatOnly: policy?.enterpriseSeatOnly,
		entitlementVerified: entitlementStatus === "verified",
		creditBalance: creditObs,
		authProvenance: prov ?? undefined,
		now,
	});

	const decision: ShadowDecision = funding.zeroCashGuaranteed ? "allow_zero_cash" : "hold";

	return {
		domainId,
		role: plan.role,
		surface,
		requestedModel,
		ok: plan.ok,
		decision,
		zeroCashGuaranteed: funding.zeroCashGuaranteed,
		holdReason: funding.holdReason,
		routeId: plan.route.routeId,
		requestedPayer: plan.requestedPayer,
		effectivePayer: plan.effectivePayer,
		billingClass,
		fundingCategory: funding.fundingCategory,
		entitlementStatus: funding.entitlementStatus,
		paidContinuation: funding.paidContinuation,
		autoReload: funding.autoReload,
		billingMode: funding.billingMode,
		creditBalance: funding.creditBalance,
		authFreshness: funding.authFreshness,
		authProvenance: funding.authProvenance,
		fallbackUsed: plan.fallbackUsed,
		paidFallbackUsed: plan.paidFallbackUsed,
		blockReason: plan.blockReason,
		blockCodes: plan.blockCodes,
	};
};

const summarizeFailover = (chain: string[], guard: FailoverChainGuard): ShadowFailoverSummary => ({
	switchAll: guard.switchAll,
	chain: [...chain],
	allowedHops: guard.hops.filter((h) => h.allowed).length,
	totalHops: guard.hops.length,
	selectedModel: guard.selected?.modelId ?? null,
	hops: guard.hops.map((h) => ({
		index: h.index,
		modelId: h.modelId,
		role: h.role,
		allowed: h.allowed,
		codes: [...h.codes],
	})),
});

const summarizeGate = (domainId: DomainId, gate: ShadowGateResult): ShadowGateSummary => ({
	domainId,
	promote: gate.promote,
	recommendedMode: gate.recommendedMode,
	records: gate.counts.records,
	unmetChecks: gate.checks.filter((c) => !c.pass).map((c) => c.id),
});

export interface ShadowSnapshotOptions {
	home?: string;
	tree?: WorkspaceTree;
	threadId?: number;
	quota?: { plans?: Record<string, string | undefined>; anthropic?: { overageInUse?: boolean } | null } | null;
	health?: Record<string, ProviderHealthEntry>;
	entitlements?: Record<string, Partial<Entitlement>>;
	creditBalances?: Record<string, CreditBalanceObservation>;
	payerPolicies?: Record<string, PayerPolicyState>;
	launchReservationInput?: ShadowLaunchReservationInput;
	observedPayers?: readonly ObservedPayerRow[];
	registry?: RoutingRegistry;
	now?: number;
	configOverride?: Partial<ShadowRoutingSnapshot["config"]>;
}

const domainAndRoleOfRow = (id: string): { domainId: DomainId; role: RouteRole; payerId: string } | null => {
	if (id === "anthropic-threads") return { domainId: "work", role: "thread", payerId: "work-sub" };
	if (id === "anthropic-threads-personal") return { domainId: "personal", role: "thread", payerId: "personal-sub" };
	if (id === "anthropic-cc") return { domainId: "work", role: "worker", payerId: "work-worker-sub" };
	if (id === "anthropic-cc-personal") return { domainId: "personal", role: "worker", payerId: "personal-worker-sub" };
	if (id === "google-api") return { domainId: "work", role: "thread", payerId: "work-api" };
	if (id === "google-helium") return { domainId: "work", role: "worker", payerId: "work-worker-api" };
	if (id === "google-helium-personal") return { domainId: "personal", role: "worker", payerId: "personal-worker-api" };
	return null;
};

/**
 * Pure/read-only shadow snapshot of account routing under current Log = f(config) settings.
 * Never switches live models, mutates failover state, changes provider settings, or sends paid probes.
 */
export const buildShadowRoutingSnapshot = (opts: ShadowSnapshotOptions = {}): ShadowRoutingSnapshot => {
	const home = opts.home ?? logHome();
	const now = opts.now ?? Date.now();
	const domainCfg = readShadowDomainConfig(home);
	const acct = (v: unknown): AnthropicAccount => (v === "personal" ? "personal" : "ap");

	const cfg: ShadowRoutingSnapshot["config"] = {
		mode: opts.configOverride?.mode ?? domainCfg.mode,
		defaultDomain: opts.configOverride?.defaultDomain ?? domainCfg.defaultDomain,
		workRooms: opts.configOverride?.workRooms ?? domainCfg.workRooms,
		personalRooms: opts.configOverride?.personalRooms ?? domainCfg.personalRooms,
		workThreads: opts.configOverride?.workThreads ?? domainCfg.workThreads,
		personalThreads: opts.configOverride?.personalThreads ?? domainCfg.personalThreads,
		threadsModel: opts.configOverride?.threadsModel ?? conf("threads.model", home),
		threadsAccount: opts.configOverride?.threadsAccount ?? acct(conf("threads.account", home)),
		workersModel: opts.configOverride?.workersModel ?? conf("workers.model", home),
		workersAccount: opts.configOverride?.workersAccount ?? acct(conf("workers.account", home)),
		nightlyModel: opts.configOverride?.nightlyModel ?? conf("nightly.model", home),
		nightlyAccount: opts.configOverride?.nightlyAccount ?? acct(conf("nightly.account", home)),
		backupAll: opts.configOverride?.backupAll ?? conf("backup.all", home),
		backupChain: opts.configOverride?.backupChain ?? [...conf("backup.chain", home)],
	};

	const registry = opts.registry ?? buildDefaultRegistrySnapshot();
	const quotas = opts.quota?.plans ? quotaPressureFromPlanStates(opts.quota.plans) : undefined;
	const runtime: RuntimeState = {
		now,
		...(quotas && Object.keys(quotas).length ? { quotas } : {}),
		...(opts.health ? { health: opts.health } : {}),
		...(opts.entitlements ? { entitlements: opts.entitlements } : {}),
		...(opts.creditBalances ? { creditBalances: opts.creditBalances } : {}),
	};
	const overageActive = Boolean(opts.quota?.anthropic?.overageInUse);

	const resolvedThread =
		typeof opts.threadId === "number" && Number.isInteger(opts.threadId) && opts.threadId > 0
			? resolveThreadDomain(opts.threadId, cfg, opts.tree)
			: null;

	const plans: ShadowRouteSummary[] = [];
	const domains: readonly DomainId[] = ["work", "personal"];
	const threadAccounts = providerAccountsForSelection("thread", cfg.threadsAccount);
	const workerAccounts = providerAccountsForSelection("worker", cfg.workersAccount);
	const nightlyAccounts = providerAccountsForSelection("worker", cfg.nightlyAccount);

	for (const domainId of domains) {
		const threadPlan = planRoute(
			registry,
			{ domainId, role: "thread", requestedModel: cfg.threadsModel, providerAccounts: threadAccounts },
			runtime,
		);
		plans.push(summarizePlan(domainId, "threads", cfg.threadsModel, threadPlan, overageActive, opts.payerPolicies, now));

		const workerModelId = `worker:${cfg.workersModel}`;
		const workerPlan = planRoute(
			registry,
			{ domainId, role: "worker", requestedModel: workerModelId, providerAccounts: workerAccounts },
			runtime,
		);
		plans.push(summarizePlan(domainId, "workers", workerModelId, workerPlan, overageActive, opts.payerPolicies, now));

		const nightlyModelId = `worker:${cfg.nightlyModel}`;
		const nightlyPlan = planRoute(
			registry,
			{ domainId, role: "worker", requestedModel: nightlyModelId, providerAccounts: nightlyAccounts },
			runtime,
		);
		plans.push(summarizePlan(domainId, "nightly", nightlyModelId, nightlyPlan, overageActive, opts.payerPolicies, now));
	}

	const failoverGuard = summarizeFailover(
		cfg.backupChain,
		guardFailoverChain(
			registry,
			{
				chain: cfg.backupChain,
				domainIds: cfg.backupAll ? ["work", "personal"] : [cfg.defaultDomain],
				switchAll: cfg.backupAll,
				role: "thread",
				providerAccounts: threadAccounts,
			},
			runtime,
		),
	);

	// Passive shadow telemetry records over observed day buckets (strictly passive_observation, never probes).
	const records: ShadowTelemetryRecord[] = [];
	if (cfg.mode === "shadow" && opts.observedPayers?.length) {
		for (const row of opts.observedPayers) {
			if (row.turns <= 0) continue;
			const mapped = domainAndRoleOfRow(row.id);
			if (!mapped) continue;
			const plan = planRoute(
				registry,
				{ domainId: mapped.domainId, role: mapped.role, requestedPayer: mapped.payerId },
				runtime,
			);
			const built = buildShadowTelemetryRecord(
				registry,
				plan,
				plan.route
					? {
							source: "passive_observation",
							at: now,
							payerId: plan.effectivePayer ?? undefined,
							hostId: plan.route.hostId,
							tokens: row.tokens,
							result: { ok: true, verified: row.entitlementStatus === "verified" },
						}
					: undefined,
			);
			if (built.ok) records.push(built.record);
		}
	}

	const evidenceGate: ShadowGateSummary[] = domains.map((domainId) =>
		summarizeGate(domainId, evaluateShadowEvidenceGate(records, { domainId })),
	);

	const launchReservation = evaluateLaunchReservation(
		opts.launchReservationInput ?? {
			maxConcurrentLaunches: 4,
			inFlightLaunches: 0,
			reservedUsd: 0,
			estimatedLaunchWorstCaseUsd: 0,
			verifiedRemainingBudgetUsd: "unknown",
			providerBillingLagMs: PROVIDER_BILLING_LAG_MS,
			unsettledLagExposureUsd: 0,
		},
	);

	return {
		schema: "log.usage.routing-shadow/1",
		mode: cfg.mode,
		liveSwitchingEnabled: false,
		liveProbesEnabled: false,
		autoFallbackMutated: false,
		at: now,
		config: cfg,
		resolvedThread,
		plans,
		failoverGuard,
		evidenceGate,
		launchReservation,
		recordsCount: records.length,
	};
};

export { providerAccountHealthKey };

export type ShadowAttemptSurface = "thread" | "llm_query" | "worker";

export interface ProviderAccountHealthSnapshot {
	readonly healthKey: string;
	readonly provider: string;
	readonly accountId: string;
	readonly scope: "account" | "provider_unscoped" | "unknown";
	readonly status: "healthy" | "tripped" | "unknown";
	readonly tripped: boolean;
	readonly failures: number;
	readonly reason: string | null;
	readonly trippedAt: number | null;
	readonly cooldownUntil: number | null;
}

export interface ShadowFailoverDecisionInput {
	readonly registry?: RoutingRegistry;
	readonly surface?: ShadowAttemptSurface;
	/** Resolved domain for the failing thread/call. Unset/null/"unknown" fails closed (blocked, never cross-account). */
	readonly domainId?: DomainId | "unknown" | null;
	/** Domains affected if switchAll is true (e.g. ["work", "personal"] for a mixed fleet). */
	readonly affectedDomains?: readonly (DomainId | "unknown")[];
	readonly switchAll: boolean;
	readonly chain: readonly string[];
	readonly providerAccounts?: Record<string, string>;
	readonly failedProvider?: string;
	readonly failedAccountId?: string;
	readonly failureReason?: string;
	readonly health?: Record<string, ProviderHealthEntry>;
	readonly entitlements?: Record<string, Partial<Entitlement>>;
	readonly creditBalances?: Record<string, CreditBalanceObservation>;
	readonly now?: number;
	readonly defaultCooldownMs?: number;
}

export type ShadowFailoverOutcome = "allow_switch_all" | "fallback_per_thread" | "blocked";

export interface ShadowFailoverDecision {
	readonly mode: "shadow";
	readonly enforced: false;
	readonly liveSwitchingEnabled: false;
	readonly liveProbesEnabled: false;
	readonly surface: ShadowAttemptSurface;
	readonly domainId: DomainId | "unknown";
	readonly requestedScope: "all" | "thread";
	readonly effectiveScope: "all" | "thread" | "none";
	readonly decision: ShadowFailoverOutcome;
	readonly switchAllRejected: boolean;
	readonly switchAllRejectionCodes: readonly string[];
	readonly selectedModelId: string | null;
	readonly selectedRouteId: string | null;
	readonly selectedPayerId: string | null;
	readonly selectedAccountId: string | null;
	readonly selectedProvider: string | null;
	readonly selectedHealthKey: string | null;
	readonly blockReasons: readonly string[];
	readonly evaluatedHealth: readonly ProviderAccountHealthSnapshot[];
}

export interface ShadowAttemptContext {
	readonly threadId?: number | null;
	readonly parentThreadId?: number | null;
	readonly parentRunId?: string | null;
	readonly callId?: string | null;
	readonly jobId?: string | null;
}

export interface ShadowAttemptReceiptInput extends ShadowFailoverDecisionInput {
	readonly context?: ShadowAttemptContext;
	readonly requestedModel?: string | null;
	readonly actualExecution?: {
		readonly provider: string;
		readonly accountId: string;
		readonly modelId: string;
		readonly observed: boolean;
	} | null;
}

export interface ShadowAttemptReceipt {
	readonly schema: "log.shadow-attempt-receipt/v1";
	readonly mode: "shadow";
	readonly enforced: false;
	readonly liveSwitchingEnabled: false;
	readonly liveProbesEnabled: false;
	readonly recordedAt: number;
	readonly surface: ShadowAttemptSurface;
	readonly context: {
		readonly threadId: number | null;
		readonly parentThreadId: number | null;
		readonly parentRunId: string | null;
		readonly callId: string | null;
		readonly jobId: string | null;
	};
	readonly requested: {
		readonly domainId: DomainId | "unknown";
		readonly modelId: string | null;
		readonly failedProvider: string | null;
		readonly failedAccountId: string | null;
		readonly failedHealthKey: string | null;
		readonly switchAll: boolean;
		readonly affectedDomains: readonly string[];
		readonly chain: readonly string[];
	};
	readonly actual: {
		readonly provider: string | null;
		readonly accountId: string | null;
		readonly modelId: string | null;
		readonly healthKey: string | null;
		readonly observed: boolean;
	};
	readonly shadow: ShadowFailoverDecision;
}

const deepFreeze = <T>(value: T): Readonly<T> => {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const k of Object.keys(value as Record<string, unknown>)) {
			deepFreeze((value as Record<string, unknown>)[k]);
		}
	}
	return value;
};

/**
 * Resolve health identity for a specific (provider, accountId) pair without conflating sibling accounts.
 * Prefers exact `provider:accountId` entries; falls back to legacy bare `provider` entries marked `provider_unscoped`.
 */
export const resolveProviderAccountHealth = (
	provider: string,
	accountId: string,
	health: Record<string, ProviderHealthEntry> = {},
	now = Date.now(),
	defaultCooldownMs = 30 * 60_000,
): ProviderAccountHealthSnapshot => {
	const healthKey = providerAccountHealthKey(provider, accountId);
	const exact = health[healthKey];
	const fallback = exact === undefined ? health[provider] : undefined;
	const entry = exact ?? fallback;
	const scope: ProviderAccountHealthSnapshot["scope"] =
		exact !== undefined ? "account" : fallback !== undefined ? "provider_unscoped" : "unknown";
	if (!entry) {
		return deepFreeze({
			healthKey,
			provider,
			accountId,
			scope,
			status: "unknown",
			tripped: false,
			failures: 0,
			reason: null,
			trippedAt: null,
			cooldownUntil: null,
		});
	}
	const cooldown = entry.cooldownMs ?? defaultCooldownMs;
	const cooldownUntil = entry.trippedAt !== undefined ? entry.trippedAt + cooldown : null;
	const tripped = entry.status === "tripped" && (cooldownUntil === null || now < cooldownUntil);
	return deepFreeze({
		healthKey,
		provider,
		accountId,
		scope,
		status: tripped ? "tripped" : "healthy",
		tripped,
		failures: entry.failures ?? 0,
		reason: entry.reason ?? null,
		trippedAt: entry.trippedAt ?? null,
		cooldownUntil,
	});
};

const isKnownDomain = (d: unknown, registry: RoutingRegistry): d is DomainId =>
	(d === "work" || d === "personal") && registry.domains.some((dom) => dom.domainId === d);

const uniqueCodesFromGuard = (guard: FailoverChainGuard): string[] => {
	const set = new Set<string>();
	for (const hop of guard.hops) {
		if (!hop.allowed) {
			for (const dom of hop.domains) {
				for (const c of dom.codes) set.add(c);
			}
		}
	}
	return [...set].sort();
};

/**
 * Strictly shadow-only policy-guarded failover evaluation.
 * Rejects mixed-domain switchAll unless every affected domain allows the exact candidate hop & provider account,
 * falling back to per-thread allowed fallback or an explicit blocked receipt. Never mutates live routes or health.
 */
export const evaluateShadowFailoverDecision = (input: ShadowFailoverDecisionInput): ShadowFailoverDecision => {
	const registry = input.registry ?? buildDefaultRegistrySnapshot();
	const now = input.now ?? Date.now();
	const surface: ShadowAttemptSurface = input.surface ?? "thread";
	const role: RouteRole = surface === "worker" ? "worker" : "thread";
	const defaultCooldownMs = input.defaultCooldownMs ?? 30 * 60_000;
	const requestedScope: "all" | "thread" = input.switchAll ? "all" : "thread";

	// Clone health map purely in memory and mark the failing provider:account identity tripped for shadow evaluation.
	const shadowHealth: Record<string, ProviderHealthEntry> = { ...(input.health ?? {}) };
	if (input.failedProvider) {
		const failedKey = input.failedAccountId
			? providerAccountHealthKey(input.failedProvider, input.failedAccountId)
			: input.failedProvider;
		const prev = shadowHealth[failedKey];
		shadowHealth[failedKey] = {
			status: "tripped",
			reason: input.failureReason ?? "provider halt (shadow)",
			trippedAt: now,
			cooldownMs: defaultCooldownMs,
			failures: (prev?.failures ?? 0) + 1,
		};
	}

	const runtime: RuntimeState = {
		now,
		health: shadowHealth,
		failover: { cooldownMs: defaultCooldownMs },
		...(input.entitlements ? { entitlements: input.entitlements } : {}),
		...(input.creditBalances ? { creditBalances: input.creditBalances } : {}),
	};

	// Collect provider:account health identity snapshots for all candidate payers in the registry.
	const seenHealth = new Set<string>();
	const evaluatedHealth: ProviderAccountHealthSnapshot[] = [];
	for (const payer of registry.payers) {
		const key = providerAccountHealthKey(payer.provider, payer.accountId);
		if (seenHealth.has(key)) continue;
		seenHealth.add(key);
		evaluatedHealth.push(resolveProviderAccountHealth(payer.provider, payer.accountId, shadowHealth, now, defaultCooldownMs));
	}
	if (input.failedProvider && input.failedAccountId) {
		const fk = providerAccountHealthKey(input.failedProvider, input.failedAccountId);
		if (!seenHealth.has(fk)) {
			evaluatedHealth.push(resolveProviderAccountHealth(input.failedProvider, input.failedAccountId, shadowHealth, now, defaultCooldownMs));
		}
	}

	// Fail closed on unset/unknown domain: never allow cross-account fallback.
	if (!isKnownDomain(input.domainId, registry)) {
		return deepFreeze({
			mode: "shadow",
			enforced: false,
			liveSwitchingEnabled: false,
			liveProbesEnabled: false,
			surface,
			domainId: "unknown",
			requestedScope,
			effectiveScope: "none",
			decision: "blocked",
			switchAllRejected: input.switchAll,
			switchAllRejectionCodes: input.switchAll ? ["domain_unknown"] : [],
			selectedModelId: null,
			selectedRouteId: null,
			selectedPayerId: null,
			selectedAccountId: null,
			selectedProvider: null,
			selectedHealthKey: null,
			blockReasons: ["domain_unknown"],
			evaluatedHealth,
		});
	}

	const resolvedDomain: DomainId = input.domainId;

	const resolveSelectionDetails = (domainId: DomainId, selected: { index: number; modelId: string }) => {
		const plan = planRoute(
			registry,
			{
				domainId,
				role,
				requestedModel: selected.modelId,
				providerAccounts: input.providerAccounts,
				fallbackHop: selected.index > 0,
			},
			runtime,
		);
		const route = plan.route;
		const payer = route ? registry.payers.find((p) => p.payerId === route.payerId) ?? null : null;
		return {
			selectedModelId: selected.modelId,
			selectedRouteId: route?.routeId ?? null,
			selectedPayerId: payer?.payerId ?? null,
			selectedAccountId: payer?.accountId ?? null,
			selectedProvider: payer?.provider ?? null,
			selectedHealthKey: payer ? providerAccountHealthKey(payer.provider, payer.accountId) : null,
		};
	};

	const chainList = [...input.chain];
	let switchAllRejected = false;
	let switchAllRejectionCodes: string[] = [];

	if (input.switchAll) {
		const affected = input.affectedDomains?.length ? [...input.affectedDomains] : [resolvedDomain];
		const hasUnknownAffected = affected.some((d) => !isKnownDomain(d, registry));
		if (hasUnknownAffected) {
			switchAllRejected = true;
			switchAllRejectionCodes = ["domain_unknown"];
		} else {
			const allGuard = guardFailoverChain(
				registry,
				{
					chain: chainList,
					domainIds: affected as DomainId[],
					switchAll: true,
					role,
					providerAccounts: input.providerAccounts,
				},
				runtime,
			);
			if (allGuard.selected) {
				const sel = resolveSelectionDetails(resolvedDomain, allGuard.selected);
				return deepFreeze({
					mode: "shadow",
					enforced: false,
					liveSwitchingEnabled: false,
					liveProbesEnabled: false,
					surface,
					domainId: resolvedDomain,
					requestedScope,
					effectiveScope: "all",
					decision: "allow_switch_all",
					switchAllRejected: false,
					switchAllRejectionCodes: [],
					...sel,
					blockReasons: [],
					evaluatedHealth,
				});
			}
			switchAllRejected = true;
			switchAllRejectionCodes = uniqueCodesFromGuard(allGuard);
		}
	}

	// Per-thread allowed fallback for the failing thread's own resolved domain only.
	const perThreadGuard = guardFailoverChain(
		registry,
		{
			chain: chainList,
			domainIds: [resolvedDomain],
			switchAll: false,
			role,
			providerAccounts: input.providerAccounts,
		},
		runtime,
	);

	if (perThreadGuard.selected) {
		const sel = resolveSelectionDetails(resolvedDomain, perThreadGuard.selected);
		return deepFreeze({
			mode: "shadow",
			enforced: false,
			liveSwitchingEnabled: false,
			liveProbesEnabled: false,
			surface,
			domainId: resolvedDomain,
			requestedScope,
			effectiveScope: "thread",
			decision: "fallback_per_thread",
			switchAllRejected,
			switchAllRejectionCodes,
			...sel,
			blockReasons: [],
			evaluatedHealth,
		});
	}

	const blockReasons = uniqueCodesFromGuard(perThreadGuard);
	return deepFreeze({
		mode: "shadow",
		enforced: false,
		liveSwitchingEnabled: false,
		liveProbesEnabled: false,
		surface,
		domainId: resolvedDomain,
		requestedScope,
		effectiveScope: "none",
		decision: "blocked",
		switchAllRejected,
		switchAllRejectionCodes,
		selectedModelId: null,
		selectedRouteId: null,
		selectedPayerId: null,
		selectedAccountId: null,
		selectedProvider: null,
		selectedHealthKey: null,
		blockReasons: blockReasons.length ? blockReasons : ["no_viable_candidate"],
		evaluatedHealth,
	});
};

/**
 * Build a deeply frozen, immutable shadow attempt receipt covering threads, nested llm_query calls, and workers.
 * Never mutates live routes, provider health stores, or billing settings.
 */
export const buildShadowAttemptReceipt = (input: ShadowAttemptReceiptInput): ShadowAttemptReceipt => {
	const now = input.now ?? Date.now();
	const shadow = evaluateShadowFailoverDecision({ ...input, now });
	const ctx = input.context ?? {};
	const act = input.actualExecution ?? null;
	const failedHealthKey =
		input.failedProvider && input.failedAccountId
			? providerAccountHealthKey(input.failedProvider, input.failedAccountId)
			: input.failedProvider ?? null;

	return deepFreeze({
		schema: "log.shadow-attempt-receipt/v1",
		mode: "shadow",
		enforced: false,
		liveSwitchingEnabled: false,
		liveProbesEnabled: false,
		recordedAt: now,
		surface: shadow.surface,
		context: {
			threadId: ctx.threadId ?? null,
			parentThreadId: ctx.parentThreadId ?? null,
			parentRunId: ctx.parentRunId ?? null,
			callId: ctx.callId ?? null,
			jobId: ctx.jobId ?? null,
		},
		requested: {
			domainId: shadow.domainId,
			modelId: input.requestedModel ?? null,
			failedProvider: input.failedProvider ?? null,
			failedAccountId: input.failedAccountId ?? null,
			failedHealthKey,
			switchAll: input.switchAll,
			affectedDomains: [...(input.affectedDomains ?? (shadow.domainId !== "unknown" ? [shadow.domainId] : []))],
			chain: [...input.chain],
		},
		actual: {
			provider: act?.provider ?? null,
			accountId: act?.accountId ?? null,
			modelId: act?.modelId ?? null,
			healthKey: act ? providerAccountHealthKey(act.provider, act.accountId) : null,
			observed: act?.observed ?? false,
		},
		shadow,
	});
};

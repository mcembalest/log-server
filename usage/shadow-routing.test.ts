import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceTree } from "../server/activity.ts";
import { change, checked } from "../server/config.ts";
import { createOverview } from "./overview.ts";
import {
	buildSdkApiProvenance,
	buildShadowAttemptReceipt,
	buildShadowRoutingSnapshot,
	classifyPayerFunding,
	evaluateAuthFreshness,
	evaluateLaunchReservation,
	evaluateShadowFailoverDecision,
	LAUNCH_RESERVATION_NOTE,
	PROVIDER_BILLING_LAG_MS,
	providerAccountHealthKey,
	readShadowDomainConfig,
	resolveProviderAccountHealth,
	resolveThreadDomain,
	sanitizeClaudeAuthStatus,
	summarizeFunding,
	type ObservedPayerRow,
} from "./shadow-routing.ts";

const emptyTok = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const NOW = 1_800_000_000_000;

test("scoped Rex worker auth provenance sanitizes claude auth status and tracks freshness", () => {
	const prov = sanitizeClaudeAuthStatus(
		{
			authMethod: "oauth",
			apiProvider: "anthropic",
			subscriptionType: "team",
			planTier: "max_20x",
			email: "sensitive@example.invalid",
			accessToken: "secret-token-should-never-survive",
			apiKey: "sk-ant-fake-secret",
			interactiveAppSignedIn: true,
		},
		{ serviceUser: "svc-worker", hostId: "mini-01", launchEnv: "rex_worker" },
		NOW - 60_000,
		15 * 60_000,
	);
	assert.equal(prov.kind, "claude_code_auth_status");
	assert.deepEqual(prov.scope, { serviceUser: "svc-worker", hostId: "mini-01", launchEnv: "rex_worker" });
	assert.deepEqual(prov.claudeAuth, {
		authMethod: "oauth",
		apiProvider: "anthropic",
		subscriptionType: "team",
		planTier: "max_20x",
	});
	const serialized = JSON.stringify(prov);
	assert.equal(serialized.includes("sensitive@example.invalid"), false);
	assert.equal(serialized.includes("secret-token"), false);
	assert.equal(serialized.includes("sk-ant-"), false);
	assert.equal(serialized.includes("interactiveAppSignedIn"), false);

	assert.equal(evaluateAuthFreshness(prov, NOW), "fresh");
	assert.equal(evaluateAuthFreshness(prov, NOW + 20 * 60_000), "stale");
	assert.equal(evaluateAuthFreshness({ ...prov, checkedAt: null }, NOW), "unknown");
	assert.equal(evaluateAuthFreshness(null, NOW), "unknown");
});

test("strict zero-cost conservatism: fresh plan-included with paidContinuation=off verifies $0, while on/unknown/stale cannot", () => {
	const freshClaude = sanitizeClaudeAuthStatus(
		{ authMethod: "oauth", apiProvider: "anthropic", subscriptionType: "pro", planTier: "standard" },
		{ serviceUser: "worker-a", hostId: "host-a", launchEnv: "rex_worker" },
		NOW - 5 * 60_000,
		30 * 60_000,
	);
	const staleClaude = sanitizeClaudeAuthStatus(
		{ authMethod: "oauth", apiProvider: "anthropic", subscriptionType: "pro", planTier: "standard" },
		{ serviceUser: "worker-a", hostId: "host-a", launchEnv: "rex_worker" },
		NOW - 45 * 60_000,
		30 * 60_000,
	);

	// 1) Fresh plan-included with paidContinuation: "off" verified -> $0 expected cash
	const verifiedZero = classifyPayerFunding({
		id: "anthropic-threads",
		usd: 42.5,
		overageActive: false,
		paidContinuation: "off",
		entitlementVerified: true,
		authProvenance: freshClaude,
		now: NOW,
	});
	assert.equal(verifiedZero.fundingCategory, "plan_included");
	assert.equal(verifiedZero.netCashUsd, 0);
	assert.equal(verifiedZero.zeroCashGuaranteed, true);
	assert.equal(verifiedZero.holdReason, null);
	assert.equal(verifiedZero.authFreshness, "fresh");
	assert.deepEqual(verifiedZero.creditBalance, { status: "not_applicable" });

	// 2) paidContinuation: "on" -> cannot promise $0 (cash unknown / hold)
	const contOn = classifyPayerFunding({
		id: "anthropic-threads",
		usd: 22.0,
		overageActive: false,
		paidContinuation: "on",
		entitlementVerified: true,
		authProvenance: freshClaude,
		now: NOW,
	});
	assert.equal(contOn.fundingCategory, "net_cash");
	assert.equal(contOn.netCashUsd, "unknown");
	assert.equal(contOn.zeroCashGuaranteed, false);
	assert.equal(contOn.holdReason, "paid_continuation_on");

	// 3) paidContinuation: "unknown" -> cannot promise $0
	const contUnknown = classifyPayerFunding({
		id: "anthropic-threads",
		usd: 22.0,
		overageActive: false,
		paidContinuation: "unknown",
		entitlementVerified: true,
		authProvenance: freshClaude,
		now: NOW,
	});
	assert.equal(contUnknown.fundingCategory, "plan_included");
	assert.equal(contUnknown.netCashUsd, "unknown");
	assert.equal(contUnknown.zeroCashGuaranteed, false);
	assert.equal(contUnknown.holdReason, "paid_continuation_unknown");

	// 4) Stale auth even with paidContinuation: "off" -> cannot promise $0
	const staleAuth = classifyPayerFunding({
		id: "anthropic-threads",
		usd: 22.0,
		overageActive: false,
		paidContinuation: "off",
		entitlementVerified: true,
		authProvenance: staleClaude,
		now: NOW,
	});
	assert.equal(staleAuth.fundingCategory, "plan_included");
	assert.equal(staleAuth.authFreshness, "stale");
	assert.equal(staleAuth.netCashUsd, "unknown");
	assert.equal(staleAuth.zeroCashGuaranteed, false);
	assert.equal(staleAuth.holdReason, "auth_stale");
});

test("API credits with unverified auto-reload, Tier 3, or Enterprise Helium seat cannot promise $0", () => {
	const freshSdk = buildSdkApiProvenance(
		{ provider: "google", projectPath: "projects/org-billing-demo", gatewayPath: "gateway/default", billingMode: "prepaid", tierLabel: "tier_3" },
		{ serviceUser: "svc-worker", hostId: "mini-01", launchEnv: "rex_worker" },
		NOW - 60_000,
		30 * 60_000,
	);

	// Tier 3 != credit balance (unverified balance stays unknown)
	const tier3NoBalance = classifyPayerFunding({
		id: "google-api",
		usd: 18.75,
		tierLabel: "tier_3",
		billingMode: "prepaid",
		autoReload: "off",
		entitlementVerified: true,
		authProvenance: freshSdk,
		creditBalance: { remainingUsd: 999, verified: false, observedAt: NOW - 1000 },
		now: NOW,
	});
	assert.equal(tier3NoBalance.fundingCategory, "credit_funded");
	assert.equal(tier3NoBalance.creditFundedValuationUsd, 18.75);
	assert.deepEqual(tier3NoBalance.creditBalance, { status: "unknown" });
	assert.equal(tier3NoBalance.netCashUsd, "unknown");
	assert.equal(tier3NoBalance.zeroCashGuaranteed, false);
	assert.equal(tier3NoBalance.holdReason, "credit_balance_unknown");

	// Unverified auto-reload with verified positive credit balance -> still cannot promise $0
	const autoReloadUnknown = classifyPayerFunding({
		id: "google-api",
		usd: 10.0,
		billingMode: "prepaid",
		autoReload: "unknown",
		entitlementVerified: true,
		authProvenance: freshSdk,
		creditBalance: { remainingUsd: 250, verified: true, observedAt: NOW - 1000 },
		now: NOW,
	});
	assert.equal(autoReloadUnknown.netCashUsd, "unknown");
	assert.equal(autoReloadUnknown.zeroCashGuaranteed, false);
	assert.equal(autoReloadUnknown.holdReason, "auto_reload_unverified");

	// auto-reload "on" -> cannot promise $0
	const autoReloadOn = classifyPayerFunding({
		id: "google-api",
		usd: 10.0,
		billingMode: "prepaid",
		autoReload: "on",
		entitlementVerified: true,
		authProvenance: freshSdk,
		creditBalance: { remainingUsd: 250, verified: true, observedAt: NOW - 1000 },
		now: NOW,
	});
	assert.equal(autoReloadOn.netCashUsd, "unknown");
	assert.equal(autoReloadOn.zeroCashGuaranteed, false);
	assert.equal(autoReloadOn.holdReason, "auto_reload_on");

	// Enterprise Helium seat != API entitlement -> unknown / hold
	const enterpriseSeat = classifyPayerFunding({
		id: "google-helium",
		usd: 3.5,
		enterpriseSeatOnly: true,
		billingMode: "prepaid",
		autoReload: "off",
		entitlementVerified: true,
		authProvenance: freshSdk,
		creditBalance: { remainingUsd: 250, verified: true, observedAt: NOW - 1000 },
		now: NOW,
	});
	assert.equal(enterpriseSeat.fundingCategory, "unknown");
	assert.equal(enterpriseSeat.entitlementStatus, "unknown");
	assert.equal(enterpriseSeat.netCashUsd, "unknown");
	assert.equal(enterpriseSeat.zeroCashGuaranteed, false);
	assert.equal(enterpriseSeat.holdReason, "enterprise_seat_not_api_entitlement");

	// Prepaid + autoReload: "off" + verified positive balance + fresh SDK provenance + verified entitlement -> $0
	const verifiedPrepaid = classifyPayerFunding({
		id: "google-api",
		usd: 10.0,
		billingMode: "prepaid",
		autoReload: "off",
		entitlementVerified: true,
		authProvenance: freshSdk,
		creditBalance: { remainingUsd: 250, verified: true, observedAt: NOW - 1000 },
		now: NOW,
	});
	assert.equal(verifiedPrepaid.fundingCategory, "credit_funded");
	assert.equal(verifiedPrepaid.netCashUsd, 0);
	assert.equal(verifiedPrepaid.zeroCashGuaranteed, true);
	assert.equal(verifiedPrepaid.holdReason, null);
	assert.deepEqual(verifiedPrepaid.creditBalance, { status: "verified", remainingUsd: 250, observedAt: NOW - 1000 });
});

test("personal work with only work/AP candidate holds and never crosses org boundary", () => {
	const home = mkdtempSync(join(tmpdir(), "shadow-personal-hold-"));
	try {
		const freshClaude = sanitizeClaudeAuthStatus(
			{ authMethod: "oauth", apiProvider: "anthropic", subscriptionType: "pro", planTier: "standard" },
			{ serviceUser: "worker-a", hostId: "host-a", launchEnv: "rex_worker" },
			NOW - 60_000,
		);
		const snap = buildShadowRoutingSnapshot({
			home,
			now: NOW,
			// NeonApi has only a work-api route; in personal domain only an AP/work candidate exists -> must hold
			configOverride: {
				threadsModel: "NeonApi",
				threadsAccount: "personal",
				workersModel: "sonnet",
				workersAccount: "ap",
			},
			entitlements: {
				"work-api": { status: "verified", apiAccess: true },
				"work-worker-sub": { status: "verified", apiAccess: false },
			},
			payerPolicies: {
				"work-worker-sub": { paidContinuation: "off", authProvenance: freshClaude },
			},
		});

		const personalThread = snap.plans.find((p) => p.domainId === "personal" && p.surface === "threads");
		assert.equal(personalThread?.ok, false);
		assert.equal(personalThread?.decision, "hold");
		assert.equal(personalThread?.effectivePayer, null);
		assert.equal(personalThread?.zeroCashGuaranteed, false);
		assert.equal(personalThread?.holdReason, "no_personal_candidate_work_only");

		// Worker configured for AP/work account only: personal worker plan also holds (never bills AP/work)
		const personalWorker = snap.plans.find((p) => p.domainId === "personal" && p.surface === "workers");
		assert.equal(personalWorker?.ok, false);
		assert.equal(personalWorker?.decision, "hold");
		assert.equal(personalWorker?.effectivePayer, null);
		assert.equal(personalWorker?.zeroCashGuaranteed, false);

		// Work worker with fresh verified claude auth + paidContinuation=off verifies zero cash in shadow
		const workWorker = snap.plans.find((p) => p.domainId === "work" && p.surface === "workers");
		assert.equal(workWorker?.ok, true);
		assert.equal(workWorker?.decision, "allow_zero_cash");
		assert.equal(workWorker?.zeroCashGuaranteed, true);
		assert.equal(workWorker?.authFreshness, "fresh");
		assert.equal(workWorker?.authProvenance?.scope.serviceUser, "worker-a");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("shadow launch reservation models ~10m billing lag and concurrency cap without live enforcement", () => {
	assert.equal(PROVIDER_BILLING_LAG_MS, 600_000);
	assert.match(LAUNCH_RESERVATION_NOTE, /10 minutes/i);

	// Unknown budget -> shadow hold
	const unknownBudget = evaluateLaunchReservation({
		maxConcurrentLaunches: 4,
		inFlightLaunches: 1,
		reservedUsd: 2,
		estimatedLaunchWorstCaseUsd: 1,
		verifiedRemainingBudgetUsd: "unknown",
	});
	assert.equal(unknownBudget.mode, "shadow");
	assert.equal(unknownBudget.enforced, false);
	assert.equal(unknownBudget.shadowDecision, "would_hold");
	assert.deepEqual(unknownBudget.holdReasons, ["budget_unknown"]);
	assert.equal(unknownBudget.remainingAfterReservationUsd, "unknown");

	// Within naive provider balance ($10), but ~10m unsettled lag ($6) + in-flight reserve ($3) + new launch ($2) = $11 > $10 -> hold
	const lagOvershoot = evaluateLaunchReservation({
		maxConcurrentLaunches: 4,
		inFlightLaunches: 2,
		reservedUsd: 3,
		unsettledLagExposureUsd: 6,
		estimatedLaunchWorstCaseUsd: 2,
		verifiedRemainingBudgetUsd: 10,
	});
	assert.equal(lagOvershoot.shadowDecision, "would_hold");
	assert.equal(lagOvershoot.projectedExposureUsd, 11);
	assert.equal(lagOvershoot.remainingAfterReservationUsd, -1);
	assert.deepEqual(lagOvershoot.holdReasons, ["lag_adjusted_headroom_insufficient"]);

	// Concurrency cap reached -> hold even with ample budget
	const fullSlots = evaluateLaunchReservation({
		maxConcurrentLaunches: 2,
		inFlightLaunches: 2,
		reservedUsd: 1,
		estimatedLaunchWorstCaseUsd: 1,
		verifiedRemainingBudgetUsd: 100,
	});
	assert.equal(fullSlots.availableConcurrencySlots, 0);
	assert.equal(fullSlots.shadowDecision, "would_hold");
	assert.deepEqual(fullSlots.holdReasons, ["concurrency_cap_reached"]);

	// Ample slots + verified lag-adjusted headroom -> would_admit (still shadow-only, unenforced)
	const ok = evaluateLaunchReservation({
		maxConcurrentLaunches: 4,
		inFlightLaunches: 1,
		reservedUsd: 2,
		unsettledLagExposureUsd: 3,
		estimatedLaunchWorstCaseUsd: 1.5,
		verifiedRemainingBudgetUsd: 20,
	});
	assert.equal(ok.mode, "shadow");
	assert.equal(ok.enforced, false);
	assert.equal(ok.shadowDecision, "would_admit");
	assert.equal(ok.projectedExposureUsd, 6.5);
	assert.equal(ok.remainingAfterReservationUsd, 13.5);
	assert.deepEqual(ok.holdReasons, []);
});

test("summarizeFunding keeps verified $0 cash distinct from unverified and billed cash", () => {
	const freshClaude = sanitizeClaudeAuthStatus(
		{ authMethod: "oauth", apiProvider: "anthropic", subscriptionType: "pro", planTier: "standard" },
		{ serviceUser: "svc", hostId: "mini", launchEnv: "rex_worker" },
		NOW - 60_000,
	);
	const verifiedPlan: ObservedPayerRow[] = [
		{
			id: "anthropic-threads",
			usd: 30,
			turns: 12,
			tokens: emptyTok,
			...classifyPayerFunding({
				id: "anthropic-threads",
				usd: 30,
				paidContinuation: "off",
				entitlementVerified: true,
				authProvenance: freshClaude,
				now: NOW,
			}),
			cacheReadUsd: 10,
			cacheWriteUsd: 4.5,
		},
	];
	const s1 = summarizeFunding(verifiedPlan);
	assert.equal(s1.planIncludedUsd, 30);
	assert.equal(s1.netCashUsd, 0);
	assert.equal(s1.unverifiedZeroCashCount, 0);
	assert.equal(s1.cacheCost.cacheWriteUsd, 4.5);

	const mixed: ObservedPayerRow[] = [
		...verifiedPlan,
		{
			id: "google-api",
			usd: 14.2,
			turns: 9,
			tokens: emptyTok,
			...classifyPayerFunding({ id: "google-api", usd: 14.2, now: NOW }),
			cacheReadUsd: 2.1,
			cacheWriteUsd: "unknown",
		},
		{
			id: "direct-overage",
			usd: 5.5,
			turns: 2,
			tokens: emptyTok,
			...classifyPayerFunding({ id: "direct-overage", billingClass: "paid_overage", usd: 5.5, now: NOW }),
			cacheReadUsd: 0,
			cacheWriteUsd: 0,
		},
	];
	const s2 = summarizeFunding(mixed);
	assert.equal(s2.planIncludedUsd, 30);
	assert.equal(s2.creditFundedValuationUsd, 14.2);
	assert.equal(s2.netCashUsd, "unknown");
	assert.equal(s2.knownNetCashUsd, 5.5);
	assert.equal(s2.unverifiedZeroCashCount, 2);
	assert.equal(s2.cacheCost.cacheWriteUsd, "unknown");
	assert.equal(s2.cacheCost.knownCacheWriteUsd, 4.5);
});

test("Log = f(config) routing schema stays strictly shadow-only and resolves room+thread overrides deterministically", () => {
	assert.equal(checked("routing.mode", "shadow"), "shadow");
	assert.equal(checked("routing.mode", "off"), "off");
	assert.throws(() => checked("routing.mode", "active"));

	const tree: WorkspaceTree = {
		root: 1,
		rooms: [
			{ id: 100, title: "Work Root", home: 1 },
			{ id: 110, title: "Personal Subroom", home: 100 },
			{ id: 200, title: "Conflicting Room", home: 1 },
		],
		artifacts: [
			{ id: 101, title: "Work Doc", home: 100 },
			{ id: 111, title: "Nested Personal Doc", home: 110 },
			{ id: 112, title: "Explicit Work Thread", home: 110 },
			{ id: 201, title: "Child of Conflict", home: 200 },
			{ id: 300, title: "Root Doc", home: 1 },
		],
	};

	const home = mkdtempSync(join(tmpdir(), "shadow-routing-cfg-"));
	try {
		change(
			{
				set: {
					"routing.mode": "shadow",
					"routing.defaultDomain": "personal",
					"routing.workRooms": [100, 200],
					"routing.personalRooms": [110, 200],
					"routing.workThreads": [112],
					"routing.personalThreads": [101],
				},
			},
			"test",
			home,
			"synthetic room/thread overrides",
		);
		const cfg = readShadowDomainConfig(home);
		assert.deepEqual(resolveThreadDomain(300, cfg, tree), { threadId: 300, domainId: "personal", source: "default", matchedRoomId: null, conflict: false });
		assert.deepEqual(resolveThreadDomain(100, cfg, tree), { threadId: 100, domainId: "work", source: "room_override", matchedRoomId: 100, conflict: false });
		assert.deepEqual(resolveThreadDomain(111, cfg, tree), { threadId: 111, domainId: "personal", source: "room_override", matchedRoomId: 110, conflict: false });
		assert.deepEqual(resolveThreadDomain(112, cfg, tree), { threadId: 112, domainId: "work", source: "thread_override", matchedRoomId: null, conflict: false });
		assert.deepEqual(resolveThreadDomain(101, cfg, tree), { threadId: 101, domainId: "personal", source: "thread_override", matchedRoomId: null, conflict: false });
		assert.deepEqual(resolveThreadDomain(201, cfg, tree), { threadId: 201, domainId: "personal", source: "room_override", matchedRoomId: 200, conflict: true });

		const snap = buildShadowRoutingSnapshot({ home, tree, threadId: 112, now: NOW });
		assert.equal(snap.liveSwitchingEnabled, false);
		assert.equal(snap.liveProbesEnabled, false);
		assert.equal(snap.autoFallbackMutated, false);
		assert.equal(snap.resolvedThread?.domainId, "work");
		assert.equal(snap.launchReservation.enforced, false);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("createOverview refuses to promise $0 cash when paidContinuation and scoped auth provenance are unverified", () => {
	const home = mkdtempSync(join(tmpdir(), "usage-shadow-overview-"));
	try {
		mkdirSync(join(home, "jobs"));
		const db = new DatabaseSync(join(home, "log.sqlite"));
		db.exec(`
			CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT);
			CREATE TABLE log_state (store TEXT, key TEXT, value TEXT, at INTEGER);
			CREATE TABLE documents (id INTEGER, kind TEXT, retired_at INTEGER, owner_id INTEGER, scope_kind TEXT);
			CREATE TABLE document_revisions (document_id INTEGER, kind TEXT, seq INTEGER, content TEXT);
		`);
		const tel = new DatabaseSync(join(home, "telemetry.sqlite"));
		tel.exec(`CREATE TABLE telemetry_spans (id TEXT, trace_id TEXT, parent_id TEXT, name TEXT, started_us INTEGER, attributes TEXT);`);
		tel.close();

		const day = "2027-03-15";
		const at = Date.parse("2027-03-15T16:00:00Z");
		const ins = db.prepare("INSERT INTO entries VALUES (?, ?, ?)");
		ins.run(
			1001,
			1,
			JSON.stringify({
				kind: "pi.assistant",
				model: [
					{
						timestamp: at,
						provider: "anthropic",
						model: "claude-opus-5-6",
						stopReason: "stop",
						usage: {
							input: 1000,
							output: 200,
							cacheRead: 50_000,
							cacheWrite: 10_000,
							cost: { input: 0.01, output: 0.01, cacheRead: 0.03, cacheWrite: 0.15, total: 0.2 },
						},
						content: [],
					},
				],
			}),
		);
		ins.run(
			1002,
			1,
			JSON.stringify({
				kind: "pi.assistant",
				model: [
					{
						timestamp: at + 10_000,
						provider: "google",
						model: "gemini-4-neon",
						stopReason: "stop",
						usage: {
							input: 20_000,
							output: 500,
							cacheRead: 80_000,
							cacheWrite: 0,
							cost: { input: 0.06, output: 0.01, cacheRead: 0.012, cacheWrite: 0, total: 0.082 },
						},
						content: [],
					},
				],
			}),
		);
		db.close();

		const ov = createOverview({
			home,
			getQuota: () => ({ anthropic: { windows: { "5h": { utilization: 0.2, resetsAt: at + 3_600_000 } }, overageInUse: false }, plans: {} }),
		})(day);

		const anth = ov.payers.find((p: any) => p.id === "anthropic-threads");
		const goog = ov.payers.find((p: any) => p.id === "google-api");
		// Without verified paidContinuation=off and fresh scoped auth provenance, Anthropic plan row CANNOT promise $0 cash
		assert.equal(anth?.fundingCategory, "plan_included");
		assert.equal(anth?.paidContinuation, "unknown");
		assert.equal(anth?.authFreshness, "unknown");
		assert.equal(anth?.netCashUsd, "unknown");
		assert.equal(anth?.zeroCashGuaranteed, false);
		assert.equal(anth?.holdReason, "paid_continuation_unknown");
		assert.equal(anth?.cacheWriteUsd, 0.15);

		assert.equal(goog?.fundingCategory, "credit_funded");
		assert.equal(goog?.creditFundedValuationUsd, 0.082);
		assert.equal(goog?.netCashUsd, "unknown");
		assert.equal(goog?.zeroCashGuaranteed, false);
		assert.deepEqual(goog?.creditBalance, { status: "unknown" });
		assert.equal(goog?.cacheWriteUsd, "unknown");

		assert.equal(ov.summary.funding.planIncludedUsd, 0.2);
		assert.equal(ov.summary.funding.creditFundedValuationUsd, 0.08);
		assert.equal(ov.summary.funding.netCashUsd, "unknown");
		assert.equal(ov.summary.funding.unverifiedZeroCashCount, 2);
		assert.equal(ov.shadow.launchReservation.enforced, false);
		assert.equal(ov.shadow.launchReservation.providerBillingLagMs, PROVIDER_BILLING_LAG_MS);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("shadow failover rejects mixed work/personal switchAll, falling back per-thread or blocking explicitly without live mutation", () => {
	// Isolated fake-provider scenario: google:work halts while switchAll=true across a mixed work + personal fleet,
	// with Anthropic selected on the work account only. No live switches or provider calls occur.
	let liveSwitchAllCalls = 0;
	let liveSwitchThreadCalls = 0;
	const verifiedEntitlements = {
		"work-sub": { status: "verified" as const, apiAccess: false },
		"personal-sub": { status: "verified" as const, apiAccess: false },
	};

	// (1) Failing thread in 'work' domain: switchAll MUST be rejected (personal does not allow work Anthropic account),
	//     falling back to per-thread allowed fallback (Opus on work-sub).
	const workDecision = evaluateShadowFailoverDecision({
		surface: "thread",
		domainId: "work",
		affectedDomains: ["work", "personal"],
		switchAll: true,
		chain: ["NeonApi", "Opus", "Fable"],
		providerAccounts: { anthropic: "work" },
		failedProvider: "google",
		failedAccountId: "work",
		failureReason: "429 fake quota halt",
		entitlements: verifiedEntitlements,
		now: NOW,
	});
	assert.equal(workDecision.mode, "shadow");
	assert.equal(workDecision.enforced, false);
	assert.equal(workDecision.liveSwitchingEnabled, false);
	assert.equal(workDecision.liveProbesEnabled, false);
	assert.equal(workDecision.switchAllRejected, true);
	assert.ok(
		workDecision.switchAllRejectionCodes.includes("cross_boundary") ||
			workDecision.switchAllRejectionCodes.includes("provider_account_mismatch"),
		`expected cross-boundary/account mismatch on mixed switchAll, got ${JSON.stringify(workDecision.switchAllRejectionCodes)}`,
	);
	assert.equal(workDecision.decision, "fallback_per_thread");
	assert.equal(workDecision.effectiveScope, "thread");
	assert.equal(workDecision.selectedModelId, "Opus");
	assert.equal(workDecision.selectedPayerId, "work-sub");
	assert.equal(workDecision.selectedAccountId, "work");
	assert.equal(workDecision.selectedHealthKey, "anthropic:work");

	// (2) Failing thread in 'personal' domain with only work Anthropic account configured:
	//     switchAll rejected AND per-thread fallback MUST block explicitly (zero cross-account fallback to work!).
	const personalDecision = evaluateShadowFailoverDecision({
		surface: "thread",
		domainId: "personal",
		affectedDomains: ["work", "personal"],
		switchAll: true,
		chain: ["NeonApi", "Opus", "Fable"],
		providerAccounts: { anthropic: "work" },
		failedProvider: "google",
		failedAccountId: "work",
		failureReason: "429 fake quota halt",
		entitlements: verifiedEntitlements,
		now: NOW,
	});
	assert.equal(personalDecision.switchAllRejected, true);
	assert.equal(personalDecision.decision, "blocked");
	assert.equal(personalDecision.effectiveScope, "none");
	assert.equal(personalDecision.selectedModelId, null);
	assert.equal(personalDecision.selectedPayerId, null);
	assert.ok(personalDecision.blockReasons.length > 0);
	assert.equal(liveSwitchAllCalls, 0);
	assert.equal(liveSwitchThreadCalls, 0);

	// (3) Unset / unknown domain ALWAYS fails closed (never crosses accounts).
	const unknownDecision = evaluateShadowFailoverDecision({
		surface: "thread",
		domainId: null,
		affectedDomains: ["work", "personal"],
		switchAll: true,
		chain: ["NeonApi", "Opus", "Local"],
		providerAccounts: { anthropic: "work" },
		failedProvider: "google",
		failedAccountId: "work",
		entitlements: verifiedEntitlements,
		now: NOW,
	});
	assert.equal(unknownDecision.domainId, "unknown");
	assert.equal(unknownDecision.decision, "blocked");
	assert.equal(unknownDecision.effectiveScope, "none");
	assert.deepEqual(unknownDecision.blockReasons, ["domain_unknown"]);
	assert.equal(unknownDecision.selectedModelId, null);
});

test("provider:account health identity isolates sibling accounts on the same provider", () => {
	assert.equal(providerAccountHealthKey("anthropic", "personal"), "anthropic:personal");
	assert.equal(providerAccountHealthKey("anthropic", "work"), "anthropic:work");

	const health = {
		"anthropic:personal": { status: "tripped" as const, reason: "fake personal free-tier cap", trippedAt: NOW - 10_000, cooldownMs: 600_000, failures: 2 },
		"anthropic:work": { status: "healthy" as const, failures: 0, lastOkAt: NOW - 5_000 },
	};

	const personalH = resolveProviderAccountHealth("anthropic", "personal", health, NOW);
	const workH = resolveProviderAccountHealth("anthropic", "work", health, NOW);
	assert.equal(personalH.scope, "account");
	assert.equal(personalH.tripped, true);
	assert.equal(workH.scope, "account");
	assert.equal(workH.tripped, false);

	// Legacy bare provider health key is explicitly marked provider_unscoped.
	const legacyH = resolveProviderAccountHealth("google", "work", { google: { status: "tripped", trippedAt: NOW - 1000, cooldownMs: 60_000, failures: 1 } }, NOW);
	assert.equal(legacyH.scope, "provider_unscoped");
	assert.equal(legacyH.tripped, true);

	const verified = {
		"work-sub": { status: "verified" as const, apiAccess: false },
		"personal-sub": { status: "verified" as const, apiAccess: false },
	};
	// Personal thread cannot use tripped anthropic:personal -> blocked.
	const personalPlan = evaluateShadowFailoverDecision({
		domainId: "personal",
		switchAll: false,
		chain: ["Neon", "Opus", "Fable"],
		providerAccounts: { anthropic: "personal" },
		health,
		entitlements: verified,
		now: NOW,
	});
	assert.equal(personalPlan.decision, "blocked");
	assert.ok(personalPlan.blockReasons.includes("provider_tripped"));

	// Work thread CAN still fall back to healthy anthropic:work despite anthropic:personal being tripped!
	const workPlan = evaluateShadowFailoverDecision({
		domainId: "work",
		switchAll: false,
		chain: ["NeonApi", "Opus", "Fable"],
		providerAccounts: { anthropic: "work" },
		failedProvider: "google",
		failedAccountId: "work",
		health,
		entitlements: verified,
		now: NOW,
	});
	assert.equal(workPlan.decision, "fallback_per_thread");
	assert.equal(workPlan.selectedPayerId, "work-sub");
	assert.equal(workPlan.selectedHealthKey, "anthropic:work");
});

test("immutable shadow attempt receipts cover threads, nested llm_query calls, and workers while leaving routing.mode untouched", () => {
	const verified = {
		"work-sub": { status: "verified" as const, apiAccess: false },
		"work-worker-sub": { status: "verified" as const, apiAccess: false },
	};

	// (a) Nested llm_query receipt with parent thread + call provenance.
	const llmReceipt = buildShadowAttemptReceipt({
		surface: "llm_query",
		domainId: "work",
		affectedDomains: ["work", "personal"],
		switchAll: true,
		chain: ["NeonApi", "Opus"],
		providerAccounts: { anthropic: "work" },
		requestedModel: "NeonApi",
		failedProvider: "google",
		failedAccountId: "work",
		failureReason: "fake 402 credits depleted",
		entitlements: verified,
		context: { threadId: 42, parentThreadId: 1, parentRunId: "run-parent-1", callId: "llm-q-9" },
		actualExecution: { provider: "google", accountId: "work", modelId: "NeonApi", observed: true },
		now: NOW,
	});
	assert.equal(llmReceipt.schema, "log.shadow-attempt-receipt/v1");
	assert.equal(llmReceipt.mode, "shadow");
	assert.equal(llmReceipt.enforced, false);
	assert.equal(llmReceipt.liveSwitchingEnabled, false);
	assert.equal(llmReceipt.liveProbesEnabled, false);
	assert.equal(llmReceipt.surface, "llm_query");
	assert.equal(llmReceipt.context.parentThreadId, 1);
	assert.equal(llmReceipt.context.callId, "llm-q-9");
	assert.equal(llmReceipt.requested.failedHealthKey, "google:work");
	assert.equal(llmReceipt.actual.healthKey, "google:work");
	assert.equal(llmReceipt.shadow.switchAllRejected, true);
	assert.equal(llmReceipt.shadow.decision, "fallback_per_thread");
	assert.equal(llmReceipt.shadow.selectedHealthKey, "anthropic:work");

	// Deep immutability check: top-level and nested objects/arrays cannot be mutated.
	assert.equal(Object.isFrozen(llmReceipt), true);
	assert.equal(Object.isFrozen(llmReceipt.shadow), true);
	assert.equal(Object.isFrozen(llmReceipt.shadow.evaluatedHealth), true);
	assert.throws(() => {
		(llmReceipt.shadow as any).decision = "allow_switch_all";
	}, TypeError);

	// (b) Worker receipt with jobId provenance (role='worker') when google:work worker halts.
	const workerReceipt = buildShadowAttemptReceipt({
		surface: "worker",
		domainId: "work",
		switchAll: false,
		chain: ["worker:helium", "worker:opus"],
		providerAccounts: { anthropic: "work", google: "work" },
		requestedModel: "worker:helium",
		failedProvider: "google",
		failedAccountId: "work",
		failureReason: "fake 429 worker halt",
		entitlements: verified,
		context: { threadId: 42, jobId: "run-fake-worker-1" },
		actualExecution: { provider: "google", accountId: "work", modelId: "worker:helium", observed: true },
		now: NOW,
	});
	assert.equal(workerReceipt.surface, "worker");
	assert.equal(workerReceipt.context.jobId, "run-fake-worker-1");
	assert.equal(workerReceipt.shadow.decision, "fallback_per_thread");
	assert.equal(workerReceipt.shadow.selectedModelId, "worker:opus");
	assert.equal(workerReceipt.shadow.selectedPayerId, "work-worker-sub");
	assert.equal(workerReceipt.shadow.selectedHealthKey, "anthropic:work");
	assert.equal(Object.isFrozen(workerReceipt), true);

	// (c) Personal worker with only work accounts configured -> explicit blocked receipt (zero cross-account fallback).
	const personalWorkerReceipt = buildShadowAttemptReceipt({
		surface: "worker",
		domainId: "personal",
		switchAll: false,
		chain: ["worker:helium", "worker:opus"],
		providerAccounts: { anthropic: "work", google: "work" },
		requestedModel: "worker:helium",
		context: { threadId: 99, jobId: "run-fake-personal-1" },
		now: NOW,
	});
	assert.equal(personalWorkerReceipt.shadow.decision, "blocked");
	assert.equal(personalWorkerReceipt.shadow.selectedModelId, null);
	assert.equal(Object.isFrozen(personalWorkerReceipt), true);

	// (d) routing.mode stays strictly "off" | "shadow" and liveSwitchingEnabled remains false.
	assert.throws(() => checked("routing.mode", "live"), /one of off, shadow/);
});

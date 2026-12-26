// Shared client hook and types for GET /api/usage/overview?day=YYYY-MM-DD (usage/overview.ts).
import { useEffect, useState } from "react"

export type Tok = { input: number; cacheRead: number; cacheWrite: number; output: number }

export type FundingCategory = "plan_included" | "credit_funded" | "net_cash" | "unknown"
export type EntitlementStatus = "declared" | "verified" | "unknown"
export type TriStateFlag = "off" | "on" | "unknown"
export type BillingMode = "prepaid" | "postpaid" | "unknown"
export type AuthFreshness = "fresh" | "stale" | "unknown"
export type BalanceState = { status: "verified"; remainingUsd: number; observedAt: number } | { status: "unknown" } | { status: "not_applicable" }

export type WorkerAuthProvenance = {
  scope: {
    serviceUser: string
    hostId: string
    launchEnv: "rex_worker" | "contained_worker" | "launchd_service" | "local_daemon"
  }
  kind: "claude_code_auth_status" | "sdk_api_project_gateway" | "unverified"
  claudeAuth?: { authMethod: string; apiProvider: string; subscriptionType: string; planTier: string }
  sdkApi?: { provider: string; projectPath: string; gatewayPath?: string; billingMode: BillingMode; tierLabel?: string; enterpriseSeatOnly?: boolean }
  checkedAt: number | null
  staleAfterMs: number
}

export type FundingSummary = {
  planIncludedUsd: number
  creditFundedValuationUsd: number
  netCashUsd: number | "unknown"
  knownNetCashUsd: number
  unknownValuationUsd: number
  unknownBalanceCount: number
  unverifiedZeroCashCount?: number
  overageActive: boolean
  cacheCost: {
    cacheReadUsd: number
    cacheWriteUsd: number | "unknown"
    knownCacheWriteUsd: number
    unknownCacheWriteRows: number
  }
}

export type ShadowRouteSummary = {
  domainId: "work" | "personal"
  role: "thread" | "worker"
  surface: "threads" | "workers" | "nightly"
  requestedModel: string
  ok: boolean
  decision?: "allow_zero_cash" | "allow_shadow_metered" | "hold"
  zeroCashGuaranteed?: boolean
  holdReason?: string | null
  routeId: string | null
  requestedPayer: string | null
  effectivePayer: string | null
  billingClass: string | null
  fundingCategory: FundingCategory
  entitlementStatus: EntitlementStatus
  paidContinuation?: TriStateFlag
  autoReload?: TriStateFlag
  billingMode?: BillingMode
  creditBalance: BalanceState
  authFreshness?: AuthFreshness
  authProvenance?: WorkerAuthProvenance | null
  fallbackUsed: boolean
  paidFallbackUsed: boolean
  blockReason: string | null
  blockCodes: string[]
}

export type ShadowLaunchReservation = {
  mode: "shadow"
  enforced: false
  providerBillingLagMs: number
  maxConcurrentLaunches: number
  inFlightLaunches: number
  availableConcurrencySlots: number
  reservedUsd: number
  unsettledLagExposureUsd: number
  estimatedLaunchWorstCaseUsd: number
  projectedExposureUsd: number
  remainingAfterReservationUsd: number | "unknown"
  shadowDecision: "would_admit" | "would_hold"
  holdReasons: string[]
  rationale: string
}

export type ShadowRoutingSnapshot = {
  schema: "log.usage.routing-shadow/1"
  mode: "off" | "shadow"
  liveSwitchingEnabled: false
  liveProbesEnabled: false
  autoFallbackMutated: false
  at: number
  config: {
    mode: "off" | "shadow"
    defaultDomain: "work" | "personal"
    workRooms: number[]
    personalRooms: number[]
    workThreads: number[]
    personalThreads: number[]
    threadsModel: string
    threadsAccount: string
    workersModel: string
    workersAccount: string
    nightlyModel: string
    nightlyAccount: string
    backupAll: boolean
    backupChain: string[]
  }
  resolvedThread: {
    threadId: number
    domainId: "work" | "personal"
    source: "thread_override" | "room_override" | "default"
    matchedRoomId: number | null
    conflict: boolean
  } | null
  plans: ShadowRouteSummary[]
  failoverGuard: {
    switchAll: boolean
    chain: string[]
    allowedHops: number
    totalHops: number
    selectedModel: string | null
    hops: { index: number; modelId: string; role: "primary" | "fallback"; allowed: boolean; codes: string[] }[]
  }
  evidenceGate: {
    domainId: "work" | "personal"
    promote: boolean
    recommendedMode: "shadow" | "active"
    records: number
    unmetChecks: string[]
  }[]
  launchReservation?: ShadowLaunchReservation
  recordsCount: number
}

export type PayerRow = {
  id: string
  label: string
  model: string
  who: string
  billing: string
  harness: string
  metered: boolean
  turns: number
  tokens: Tok
  usd: number
  cacheHitRate: number
  cacheReadUsd?: number
  cacheWriteUsd?: number | "unknown"
  fundingCategory?: FundingCategory
  billingClass?: string
  entitlementStatus?: EntitlementStatus
  planAllowanceEquivUsd?: number
  creditFundedValuationUsd?: number
  netCashUsd?: number | "unknown"
  zeroCashGuaranteed?: boolean
  holdReason?: string | null
  paidContinuation?: TriStateFlag
  autoReload?: TriStateFlag
  billingMode?: BillingMode
  creditBalance?: BalanceState
  authFreshness?: AuthFreshness
  authProvenance?: WorkerAuthProvenance | null
  overageActive?: boolean
}

export type HourRow = {
  hour: number
  start: number
  anthropic: number
  claudeCode: number
  geminiApi: number
  geminiPro: number
  cacheRead: number
  cacheWrite: number
  io: number
  tokens: number
  calls: number
}

export type ThreadRow = {
  id: number
  title: string
  calls: number
  usd: number
  avgContext: number
  cacheHitRate: number
  coldUsd: number
  busts: number
}

export type ReactionRow = {
  key: string
  rule: string
  thread: number
  title: string
  at: number
  value: number
  after?: number
  line: string
  reaction: string
}

export type BalanceThreadRow = {
  id: number
  title: string
  turns: number
  wakeSharePct: number
  thirdTurns: number
  thirdSharePct: number
  midTurnSteers: number
  thirdSteers: number
  fyiSteers: number
  maxSteers: number
  totalInterruptions: number
  copyTurns: number
  copyQuietPct: number
  copyUsd: number
  quietTurns: number
  quietUsd: number
  avgFirstCtx: number
  usd: number
  usdSharePct: number
}

export type BalanceHistoryDay = {
  day: string
  turns: number
  thirdTurns: number
  thirdSharePct: number
  midTurnSteers: number
  thirdSteers: number
  fyiSteers: number
  totalInterruptions: number
  copyTurns: number
  quietTurns: number
  usd: number
  thirdUsd: number
  topHubId: number | null
  topHubTitle: string | null
  topHubTurns: number
  topHubSharePct: number
}

export type TrafficBalance = {
  windowDays: number
  totals: {
    turns: number
    thirdTurns: number
    thirdSharePct: number
    midTurnSteers: number
    thirdSteers: number
    fyiSteers: number
    maxSteers: number
    totalInterruptions: number
    copyTurns: number
    copyQuietTurns: number
    copyQuietPct: number
    copyUsd: number
    quietTurns: number
    quietUsd: number
    topNonMainHub: { id: number; title: string; thirdTurns: number; thirdSharePct: number } | null
  }
  threads: BalanceThreadRow[]
  history: BalanceHistoryDay[]
}

export type Overview = {
  at: number
  day: string
  isToday: boolean
  from: number
  to: number
  summary: {
    totalUsd: number
    planEquivUsd: number
    meteredUsd: number
    yesterdayTotalUsd: number
    cacheHitRate: number
    calls: number
    tokens: Tok
    laptops: { usd: number; ap: number; mbp: number; other: number; calls: number }
    funding?: FundingSummary
  }
  quota: {
    anthropic?: {
      windows?: Record<"5h" | "7d" | "overage", { utilization?: number; status?: string; resetsAt?: number }>
      overageInUse?: boolean
    } | null
    agy?: {
      lastExhaustion?: { plan: string; at: number; resetsAt?: number }
      plans?: { pro?: { tokens: Tok; turns: number } }
    } | null
  }
  payers: PayerRow[]
  shadow?: ShadowRoutingSnapshot
  hourly: HourRow[]
  threads: ThreadRow[]
  health: {
    windowDays: number
    totalUsd: number
    calls: number
    cacheHitRate: number
    anatomy: {
      cacheWriteColdUsd: number
      cacheWriteBustUsd: number
      cacheWriteTurnUsd: number
      cacheReadUsd: number
      outputUsd: number
      inputUsd: number
      bustCount: number
      coldCount: number
    }
    threads: ThreadRow[]
    balance?: TrafficBalance
    decisions: {
      recall: { runs: number; filtered: number; poolTotal: number; keptTotal: number; avgClsMs: number; cost: number }
      mail: { total: number; deferred: number; delivered: number; cost: number }
    }
    reactions: ReactionRow[]
  }
}

// Keep the last loaded overview visible while switching days so the view never flashes blank.
export function useOverview(day?: string) {
  const [state, setState] = useState<{ key: string; data: Overview | null; loading: boolean }>({ key: "", data: null, loading: true })
  const key = day ?? ""
  useEffect(() => {
    let gone = false
    const url = key ? `/api/usage/overview?day=${encodeURIComponent(key)}` : "/api/usage/overview"
    const load = () =>
      fetch(url)
        .then((r) => (r.ok ? r.json() : null))
        .then(
          (d) => !gone && setState({ key, data: d, loading: false }),
          () => !gone && setState((s) => ({ ...s, key, loading: false })),
        )
    setState((s) => ({ ...s, loading: true }))
    load()
    const timer = setInterval(load, 30_000)
    return () => {
      gone = true
      clearInterval(timer)
    }
  }, [key])
  return state
}

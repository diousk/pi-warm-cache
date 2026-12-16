import type { CacheRetention, Model, ThinkingLevel } from "@earendil-works/pi-ai";

/** Capability state for the exact provider route, not only the model name. */
export type ProviderCapabilityState = "verified" | "unverified" | "unsupported";

export type WarmLifecycleState =
  | "idle"
  | "anchored"
  | "awaiting-reanchor"
  | "disabled"
  | "blocked";

export interface ProviderCapability {
  state: ProviderCapabilityState;
  /** Why this route received its capability state. */
  reason: string;
  /** Whether a timer may invoke the provider for this route. */
  automaticWarm: boolean;
  /** Whether an explicit one-shot probe may be attempted for this route. */
  manualProbe: boolean;
}

export type RealTurnCacheState = "hit" | "miss" | "unknown";

/** Cache usage observed on a real assistant turn, never from a warm probe. */
export interface RealTurnObservation {
  state: RealTurnCacheState;
  cacheRead: number;
  cacheWrite: number;
  input: number;
  promptTokens: number;
  provider: string;
  modelId: string;
  api: string;
  payloadFingerprint: string;
  observedAt: number | null;
  /** Explains an unknown state or the continuity evidence used. */
  reason: string;
}

export type ProbeOutcome =
  | "hit"
  | "transient-miss"
  | "miss"
  | "payload-drift"
  | "error"
  | "unavailable";

export type WarmDeferralReason = "agent busy" | "concurrency limit";

/** A scheduled warm probe that was postponed before a provider request. */
export interface WarmDeferralState {
  reason: WarmDeferralReason;
  /** Number of in-flight warm requests when the deferral was recorded. */
  activeWarmSessions: number;
  maxConcurrentWarmSessions: number;
  deferredAt: number;
}

/** One provider response from the extension's warm probe path. */
export interface ProbeObservation {
  outcome: ProbeOutcome;
  cacheRead: number;
  cacheWrite: number;
  input: number;
  output: number;
  costUsd: number;
  provider: string;
  modelId: string;
  api: string;
  payloadFingerprint: string;
  observedAt: number;
  /** Effective Codex replay mode used for this probe, when applicable. */
  replayMode?: Exclude<CodexWarmMode, "auto">;
  error?: string;
}

/** Detected cache family for interval + payload strategy. */
export type CacheFamily =
  | "anthropic-short"
  | "anthropic-long"
  | "openai-explicit"
  | "openai-implicit"
  | "xai-best-effort"
  | "opencode-go-retained"
  | "opencode-go-long-marker"
  | "opencode-go-short-marker"
  | "opencode-go-plain"
  | "unverified"
  | "unsupported";

export type AnthropicTtlMode = "5m" | "1h" | "auto";

/** How Codex warm probes replay the captured request. */
export type CodexWarmMode = "auto" | "exact" | "suffix";

/** Built-in command presets or exact Pi tool names allowed during tool runs. */
export type ToolWarmPreset = string;

export type WarmMode = "off" | "native" | "idle" | "tools" | "both";

export interface WarmCacheConfig {
  /** Explicit v2 ownership/phase policy; absent only for legacy in-memory callers. */
  mode?: WarmMode;
  /** Opt-in, version-scoped rpiv-advisor independent request warming. */
  warmAdvisor: boolean;
  /** Master switch. Default true. */
  enabled: boolean;
  /**
   * Anthropic TTL mode.
   * - 5m: short retention, ping every ~4m
   * - 1h: long retention (2x write), ping every ~50m
   * - auto: follow Pi cacheRetention / model support
   */
  anthropicTtl: AnthropicTtlMode;
  /** Keepalive interval in ms. Default null = strategy default; legacy files retain 4 minutes. */
  intervalMs: number | null;
  /** Max sessions that may run concurrent warm pings in this process. */
  maxConcurrentWarmSessions: number;
  /** Minimum cached prefix tokens before warming is useful. */
  minCachedTokens: number;
  /** Stop after this many consecutive probe failures. */
  maxConsecutiveFailures: number;
  /**
   * Idle warm cutoff in ms, measured from the last real turn.
   * null = formula max(30m, 2 x referenceMs) for every family.
   * 0 = no cutoff (warm until failure). Set with the `maxidle=` token.
   */
  maxIdleWarmMs: number | null;
  /**
   * Per-provider probe-spend ceiling in USD per campaign.
   * null = $1.00 default, active only for opencode-go.
   * 0 = unlimited. Set with the `spend=` token.
   */
  warmSpendCeilingUsd: number | null;
  /** Show the editor widget while waiting / after a probe hit. */
  showWidget: boolean;
  /** Warm user turn used only by Codex suffix replay; exact mode preserves the captured input. */
  warmSuffix: string;
  /** Max output tokens on capped warm requests. Codex ignores this because its endpoint rejects caps. */
  maxOutputTokens: number;
  /**
   * Write JSONL diagnostics to .pi/warm-cache.jsonl.
   * Default false. Enable with PI_WARM_CACHE_DEBUG=1 or /warm log.
   */
  logToFile: boolean;
  /**
   * Allow timer-based auto-warm on openai-codex-responses.
   * Default true. Replay shape is controlled separately by codexWarmMode;
   * adaptive mode falls back to suffix after an oversized exact replay, while
   * repeated oversized responses still trigger the sticky block.
   * Disable with /warm codex-off.
   */
  allowCodexAutoWarm: boolean;
  /**
   * Codex replay policy. auto starts with a bounded suffix and switches to
   * exact replay after a comparable real-turn miss proves the suffix branch is
   * not reusable for the active route.
   */
  codexWarmMode: CodexWarmMode;
  /** Opt-in command presets allowed to warm while a tool is still executing. */
  warmDuringTools: ToolWarmPreset[];
  /** Default true: allow every tool name/command; lifecycle and spend gates still apply. */
  warmAllTools: boolean;
  /** Minimum matching-tool runtime before the first in-tool probe. */
  toolWarmMinRuntimeMs: number;
  /** Maximum provider probes during one uninterrupted matching-tool batch. */
  toolWarmMaxProbes: number;
  /** Exact provider/model ids allowed to warm; empty means all selectable models. */
  warmModels: string[];
  /** Custom provider ids aliased to a supported built-in provider. */
  providerAliases: Record<string, ProviderAliasTarget>;
}

export type ProviderAliasTarget = "anthropic";

export const DEFAULT_CONFIG: WarmCacheConfig = {
  warmAdvisor: false,
  enabled: true,
  anthropicTtl: "auto",
  intervalMs: null,
  maxConcurrentWarmSessions: 3,
  minCachedTokens: 512,
  maxConsecutiveFailures: 2,
  maxIdleWarmMs: null,
  warmSpendCeilingUsd: null,
  showWidget: true,
  warmSuffix:
    "Reply with exactly the single word: OK. Do not think. Do not explain. Do nothing else.",
  maxOutputTokens: 1,
  logToFile: false,
  allowCodexAutoWarm: true,
  codexWarmMode: "auto",
  warmDuringTools: [],
  warmAllTools: true,
  toolWarmMinRuntimeMs: 180_000,
  toolWarmMaxProbes: 6,
  warmModels: [],
  providerAliases: {},
};

/** Snapshot of the prefix we must hit on the next warm request. */
export interface CacheAnchor {
  /** Stable id for this session's cache routing (OpenAI prompt_cache_key / session affinity). */
  sessionId: string;
  provider: string;
  modelId: string;
  modelApi: string;
  thinkingLevel: ThinkingLevel | "off" | undefined;
  capability: ProviderCapability;
  /** True when this captured payload has a safe manual-probe shape. */
  manualProbeAvailable: boolean;
  cacheFamily: CacheFamily;
  cacheRetention: CacheRetention;
  /** Hash of the captured provider payload (identity / logging). */
  payloadFingerprint: string;
  /** Redacted identity of the provider cache-routing key, when present. */
  cacheKeyFingerprint: string;
  /** Compatibility prompt-size hint; authoritative values live in observations. */
  cachedTokens: number;
  /** Compatibility prompt-size hint; authoritative values live in observations. */
  promptTokens: number;
  /** Model cache-read price $/MTok when known. */
  cacheReadPricePerMTok: number;
  /** Model input price $/MTok when known. */
  inputPricePerMTok: number;
  /** False when neither model.cost nor published fallback yields a savings delta. */
  savingsKnown: boolean;
  /** Where input/cacheRead prices came from. */
  pricingSource: "model" | "unknown";
  /** Last completed activity; used for non-Anthropic warm cadence. */
  lastActivityAt: number;
  /** Start of the latest real or cache-touching probe request. Anthropic TTL starts here. */
  cacheRequestStartedAt: number;
  /**
   * Wall clock of the last real turn (capturePayload / noteAssistantUsage).
   * Probe hits never refresh this clock; it is the idle-cutoff base.
   */
  lastRealTurnAt: number;
  /** Wall clock of the last successful warm-probe hit. */
  lastProbeAt: number | null;
  /** Estimated USD saved by warm-probe hits this session (vs cold input re-read). */
  estimatedSavingsUsd: number;
  /** Cumulative estimated savings before probe costs are subtracted. */
  totalEstimatedSavedUsd: number;
  /** Cumulative provider cost for warm probes. */
  totalProbeCostUsd: number;
  /** Number of provider responses returned by the warm-probe path. */
  probeCount: number;
  probeHitCount: number;
  probeMissCount: number;
  /** Consecutive probe failures. Real turns reset this retry state. */
  consecutiveFailures: number;
  /** Latest real-turn usage and classification. Never updated by a probe. */
  latestRealTurn: RealTurnObservation;
  /** Latest warm-probe response. Never updated by a real turn. */
  latestProbe: ProbeObservation | null;
  /** Effective Codex replay mode for this captured anchor, when applicable. */
  codexReplayMode?: Exclude<CodexWarmMode, "auto">;
}

export interface WarmResult {
  ok: boolean;
  cacheHit: boolean;
  probeOutcome?: ProbeOutcome;
  capabilityState?: ProviderCapabilityState;
  capabilityReason?: string;
  /** Consecutive probe retry state at the time of this result. */
  retryState?: string;
  /** Named cache strategy used by this route. */
  family?: CacheFamily;
  /** Human-readable strategy or cadence label. */
  strategyLabel?: string;
  /** Configured delay before the next automatic probe. */
  intervalMs?: number | null;
  /** Redacted identity of the provider cache-routing key, when present. */
  cacheKeyFingerprint?: string;
  /** True when a probe was rejected before any provider request. */
  unavailable?: boolean;
  /** Set when the attempt was postponed before any provider request. */
  deferred?: WarmDeferralState;
  provider?: string;
  modelId?: string;
  api?: string;
  cacheRead: number;
  cacheWrite: number;
  input: number;
  output: number;
  costUsd: number;
  estimatedSavedUsd: number;
  error?: string;
  fingerprint: string;
}

export interface StrategyPlan {
  family: CacheFamily;
  cacheRetention: CacheRetention;
  /** Warm cadence; Anthropic counts from request start. Null means no timer. */
  intervalMs: number | null;
  /** Human label for UI, e.g. "5m prompt-cache TTL". */
  ttlLabel: string;
  /** Human label for deferred wait, e.g. "4m". Null means no timer. */
  waitLabel: string | null;
  /** Whether this plan is allowed to arm an automatic timer. */
  automaticWarm: boolean;
  /** Whether this plan permits a manual one-shot probe. */
  manualProbe: boolean;
}

export interface ResolvedModelRef {
  model: Model<any>;
  provider: string;
  modelId: string;
}

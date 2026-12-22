export interface HookInput {
    session_id?: string;
    transcript_path?: string;
    cwd?: string;
    hook_event_name?: string;
    tool_name?: string;
    tool_input?: Record<string, unknown>;
    agent_id?: string;
    agent_type?: string;
    stop_hook_active?: boolean;
    tool_response?: unknown;
    prompt?: string;
    [key: string]: unknown;
}
export declare function readStdin(): HookInput;
export declare function sessionKey(input: HookInput): string;
/**
 * Originating-session label for Reqall write attribution:
 * `claude:<session id>`, coerced to the server grammar (1–128 chars,
 * `[A-Za-z0-9][A-Za-z0-9._:-]*`). Claude Code keeps one session id across
 * compaction and resume and subagents inherit it, so the label is stable
 * for the life of the session. Correlation metadata only — never a
 * credential, never authorization, and distinct from the subscription
 * `subscriber` and from the MCP transport session.
 */
export declare function sessionLabel(input: HookInput): string;
/**
 * One-line write-attribution instruction for injected context. The label is
 * only sent where the tool schema advertises `session_id`; older servers
 * reject or ignore unknown arguments, so the model must not send it blind.
 */
export declare function attributionNote(input: HookInput): string;
/**
 * The reserved machine project for this box and OS user:
 * `.machine/<hostname>/<os-user>`. REQALL_MACHINE_NAME overrides the hostname
 * segment — set it in CI/containers where hostnames are ephemeral, so runs
 * don't mint a fresh project each time. The server auto-creates `.user` and
 * links it parent→ this project on first upsert.
 */
export declare function machineProjectName(): string;
/** Parse only a deliberate user label using the canonical policy. */
export declare function extractProjectHint(text: string | undefined): string | undefined;
/** Project names are unique case-insensitively server-side; compare the same way. */
export declare function sameProject(a: string | undefined, b: string | undefined): boolean;
/**
 * Whether the session's subscription (if any) was bound under a different
 * project than the one now resolved — a later `project_name=` selection in a
 * non-repo session, for instance. An unknown name must be validated/rebound,
 * never assumed current; retain its id only so the old cursor can be released.
 */
export declare function subscriptionStale(st: SessionState, name: string): boolean;
/** Canonical environment > Git > retained selection > portable metadata/path > machine. */
export declare function projectName(input: HookInput): string;
/** Emit additionalContext for the given event and exit 0. */
export declare function emitContext(eventName: string, context: string): void;
/**
 * Rate limiter backed by CLAUDE_PLUGIN_DATA (falls back to tmpdir).
 * Returns true when the action is allowed and records the attempt.
 * intervalMin <= 0 disables throttling.
 */
export declare function throttle(key: string, intervalMin: number): boolean;
/** Record an action as just taken, so the next throttle() call for the key waits a full interval. */
export declare function touchThrottle(key: string): void;
/** Record that the session performed persistable work. */
export declare function touchMarker(key: string): void;
/** Timestamp of a marker, or 0 when absent/unreadable. */
export declare function readMarker(key: string): number;
/** Remove a marker once its work has been handled. */
export declare function clearMarker(key: string): void;
export declare function intervalEnv(name: string, defaultMin: number): number;
/**
 * Per-session bookkeeping that several hooks share. Everything here is
 * best-effort: a missing or corrupt file reads as the empty state.
 */
export interface SessionState {
    /** Reqall project id observed from upsert_project (model or hook). */
    project_id?: number;
    project_name?: string;
    /** Labelled `project_name=` selection seen in a prompt this session. */
    prompt_project?: string;
    /** Project whose subscription (subscriber = session id) exists server-side. */
    subscribed_project_id?: number;
    /** Name that subscription was bound under, when known, so a later project change can rebind. */
    subscribed_project_name?: string;
    /** True when the hook itself created the subscription (API-key mode) and must release it. */
    subscribed_by_hook?: boolean;
    /** Server predates the subscription tools; stop trying for this session. */
    subscriptions_unavailable?: boolean;
    /** Record ids this session wrote via upsert_record, for own-write filtering. */
    written_ids?: number[];
    /** Intent ids covered by an outcome record's implements/blocks link this session. */
    reconciled?: number[];
    /** Links seen this cycle from a record to a tracked intent; `reconciled` is worked out from them. */
    intent_links?: {
        source: number;
        target: number;
        rel: 'implements' | 'blocks';
    }[];
    /** Kind and status of records seen this session, by id: what a link from one is worth. */
    seen?: Record<string, SeenRecord>;
    /** When the Stop hook last blocked for persist; unset once verified. */
    block_at?: number;
    /** The verification pass already re-blocked once for this cycle. */
    reblocked?: boolean;
    /** Last successful outcome upsert_record observed. */
    persisted_at?: number;
    /**
     * Activity up to this time is on record, or was judged not worth one. A
     * main-agent outcome write covers everything before the call was made; a
     * documenter that finishes cleanly (a `Documented:` line after a write, or
     * "Nothing to document.") covers only what preceded its launch, because it
     * works from a summary taken then.
     */
    covered_until?: number;
    /** When each in-flight outcome upsert_record was submitted, by tool_use_id. */
    write_started?: Record<string, number>;
    /** reqall-documenter runs seen this session, by agent id. */
    documenters?: Record<string, DocumenterRun>;
    /**
     * Outcome (non-intent) records this session wrote, by any writer: the main
     * agent or the reqall-documenter. The persist step updates these by id
     * instead of writing the same work a second time (GH reqall_net#128).
     */
    outcomes?: OutcomeEntry[];
}
export interface SeenRecord {
    kind?: string;
    status?: string;
}
export interface DocumenterRun {
    /** Launch time (SubagentStart). */
    at: number;
    /** SubagentStop was seen. */
    done?: boolean;
    /** The run saved at least one outcome record. */
    wrote?: boolean;
}
/** A documenter still running after this long is treated as lost. */
export declare const DOCUMENTER_GRACE_MS: number;
/** Whether a hook payload's agent type names the plugin's documenter (`reqall:reqall-documenter` or bare). */
export declare function isDocumenter(agentType: unknown): boolean;
/** Raise covered_until; never lowers it. */
export declare function coverUntil(st: SessionState, t: number): void;
export interface OutcomeEntry {
    id: number;
    kind: string;
    title: string;
}
/** Tells the persist step what is already on record for this session. */
export declare function outcomeContext(st: SessionState): string;
export declare function readState(key: string): SessionState;
export declare function updateState(key: string, mutate: (st: SessionState) => void): SessionState;
/** Remove every state, marker, throttle, and intent file belonging to a session. */
export declare function cleanupSession(key: string): void;
export declare function isMutatingBash(command: unknown): boolean;
/**
 * Whether a *successful* Bash call is routine Git bookkeeping: staging,
 * committing, pushing, or syncing, alone or chained with `&&`, or opening
 * and merging a PR. Bookkeeping mutates the repo but is not work worth a
 * record, so PostToolUse does not count it as session activity (the codex
 * plugin's mitigation for Reqall record 4982). This is a memory-density
 * classification only, never a safety allowlist: anything else stays
 * mutating. Failed calls reach post-tool via PostToolUseFailure, which
 * never asks this question; the response check below is a second guard for
 * interrupted or otherwise flagged PostToolUse payloads.
 */
export declare function isGitBookkeeping(command: unknown, response: unknown): boolean;
/**
 * A spec/arch record touched during this session. `written` entries come from
 * upsert_record (the agreed intent the work should satisfy); `consulted` ones
 * from get_record (an existing spec the intend skill selected without editing,
 * or simply read for context). `handed_off` marks entries already given to
 * persist by the PreCompact hook, so Stop asks for verification rather than a
 * second reconciliation.
 */
export interface IntentEntry {
    id: number;
    kind: string;
    title: string;
    action?: string;
    via?: 'written' | 'consulted';
    handed_off?: boolean;
}
/** Kinds whose upserts count as intent (what the work is supposed to satisfy). */
export declare function isIntentKind(kind: unknown): kind is string;
export declare function isWritten(e: IntentEntry): boolean;
/** Append an intent record to the session's JSONL intent file. */
export declare function appendIntent(key: string, entry: IntentEntry): void;
/**
 * Intent records for the session, merged by id in file order: a write is
 * sticky over a read, a later write clears a hand-off mark, and the newest
 * title wins. Consulted-only entries are capped to the most recent few.
 */
export declare function readIntents(key: string): IntentEntry[];
/** Replace the session's intent file with the given entries (empty removes it). */
export declare function writeIntents(key: string, intents: IntentEntry[]): void;
/** Rewrite the session's intent file with every entry marked as handed off to persist. */
export declare function markIntentsHandedOff(key: string): void;
/** Remove the session's intent file once the work has been reconciled. */
export declare function clearIntents(key: string): void;
export declare function fmtIntent(i: IntentEntry): string;
/**
 * Human-readable reconciliation instructions for the persist step, or '' when
 * the session touched no intent. Shared by the Stop and PreCompact hooks.
 */
export declare function intentContext(intents: IntentEntry[]): string;
/**
 * Hooks hold no OAuth token — Claude Code keeps that for the MCP connection —
 * so direct server calls are possible only when REQALL_API_KEY is set. The
 * server URL follows the plugin's user_config when Claude Code exports it,
 * else REQALL_URL, else the public server.
 */
export declare function apiKey(): string;
export declare function apiUrl(): string;
export interface McpResult {
    ok: boolean;
    data?: unknown;
    error?: string;
    /** True when the server rejected the tool name itself (older server). */
    unsupported?: boolean;
}
/** Pick the JSON-RPC message for `id` out of a streamable-HTTP SSE body. */
export declare function parseSseJsonRpc(raw: string, id: string): unknown;
/**
 * Unwrap a tools/call reply to the Reqall envelope `{ok, data}`. The server
 * returns the same JSON both as structuredContent and as a text block.
 */
export declare function normalizeMcpResult(rpc: unknown): McpResult;
/** One tools/call over streamable HTTP. Fails closed on any transport problem. */
export declare function mcpCall(tool: string, args: Record<string, unknown>, timeoutMs?: number): Promise<McpResult>;
export interface SubscriptionEvent {
    action?: string;
    record_id?: number;
    kind?: string;
    title?: string;
    actor?: string;
    /** Originating plugin session label (attributed servers): a string for this account's labelled writes, null otherwise; absent on older servers. */
    session_id?: string | null;
}
/**
 * Whether a subscription event is this session's own write and may be
 * suppressed. Attributed servers (the event carries a `session_id` key, see
 * reqall_net migration 030) allow suppression only when actor=self AND the
 * non-null label equals ours: a null label (legacy/REST write, or another
 * account) and any other label — including another session of this account
 * editing a record this session wrote — must show. Older servers expose no
 * key at all; there the written-id heuristic remains the best available.
 */
export declare function isOwnEvent(ev: SubscriptionEvent, label: string, ownIds: Set<number>): boolean;
/**
 * Own-write ids whose actor=self events a poll has now delivered. Since
 * actor=self is account-level, an id stays filtered only until its own
 * events have been consumed; a later self event for it is another session of
 * this account and must show. Ids retire on first sight, even from a
 * truncated page (has_more): a trailing event of the same write on the next
 * page then shows once as another session, which is bounded, whereas holding
 * the id until the page that never repeats it would filter it forever.
 */
export declare function consumedOwnIds(data: unknown, ownIds: number[]): number[];
/** Drop delivered own-write ids from the session state (see consumedOwnIds). */
export declare function retireOwnIds(key: string, ids: number[]): void;
/**
 * Render a poll_subscriptions result for injection, or '' when quiet. This
 * session's own writes are dropped (see isOwnEvent); other sessions of the
 * same account still show (actor=self is account-level).
 */
export declare function formatUpdates(data: unknown, ownIds: number[], label: string, maxLen?: number): string;
/** Project id out of an upsert_project reply (`{action, project: {id}}`). */
export declare function parseProjectId(data: unknown): number | undefined;
//# sourceMappingURL=common.d.ts.map
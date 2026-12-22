#!/usr/bin/env node
/**
 * PostToolUse (reqall remember | upsert_record | get_record | reconcile |
 * upsert_link | upsert_project | subscribe_project | poll_subscriptions):
 * side-effect-only bookkeeping for the other hooks. Prints nothing.
 *
 * remember and upsert_record share one server write path and result shape, so
 * everything said below about a record write holds for both.
 *
 * - upsert_record of a spec/arch → `written` intent; get_record of one →
 *   `consulted` intent (the intend skill reads the record it selects, so
 *   intent survives compaction even when nothing needed updating).
 * - every upsert_record id → written_ids, so subscription polls can drop
 *   this session's own writes; an outcome (non-intent) record is also kept
 *   with its kind and title in `outcomes`, so the Stop and PreCompact hooks
 *   can tell the persist step what is already written (the documenter and
 *   the main agent otherwise write the same work twice); one whose inline
 *   links implement/block a tracked intent marks that intent reconciled,
 *   which is what lets the Stop hook's verification pass clear it. An outcome
 *   write also advances `covered_until` (see SessionState), which is what
 *   lets the Stop hook end a turn without blocking.
 * - reconcile or upsert_link that implements/blocks a tracked intent (a link
 *   between existing records, or the repair for a failed inline link)
 *   reconciles it the same way. What a link is worth depends on the record it
 *   comes from (see settles), and is judged again when that record changes.
 *
 * Which intent a link covers is read from its stored direction. Inverse
 * labels (implemented_by, blocked_by) come back as the canonical relationship
 * with direction "incoming", so there target_id names the outcome and the
 * written record is the one covered.
 * - upsert_project → project_id / project_name for later polls.
 * - subscribe_project → subscribed_project_id, so UserPromptSubmit knows the
 *   model already subscribed and can ask it to poll, or to rebind after the
 *   session's project changes. The name the subscription was bound under is
 *   filled by whichever of the two trackers lands second (parallel tool
 *   calls run their hooks side by side, so upsert_project's may finish
 *   after subscribe_project's).
 *
 * Also registered on PreToolUse for remember and upsert_record, where it only notes the
 * submission time that a main-agent outcome write is later credited with.
 * Both registrations are synchronous so that time is on file before the
 * write, and the write's result before the session's next tool call.
 * - poll_subscriptions by the model → own-write ids whose actor=self events
 *   were delivered are retired, so a later same-account edit still shows.
 *
 * The MCP tool response reaches hooks as a content-block array
 * ([{type:'text', text:'...'}]), a full MCP result, or a parsed object; see
 * payloadOf.
 */
import { appendIntent, consumedOwnIds, coverUntil, isDocumenter, isIntentKind, parseProjectId, readIntents, readState, readStdin, retireOwnIds, sessionKey, updateState, } from './common.js';
const asObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : undefined);
const list = (v) => (Array.isArray(v) ? v.map(asObj).filter((o) => o !== undefined) : []);
const str = (v) => (typeof v === 'string' ? v : undefined);
const num = (v) => (typeof v === 'number' ? v : undefined);
const isRecords = (table) => table === undefined || table === 'records';
/**
 * The result payload inside a tool response. Only the wrapping is searched:
 * what lies inside the payload (a record body may well hold JSON of its own)
 * is data and is never read as a result. A text block is either plain JSON or
 * a one-line summary followed by the JSON.
 */
function payloadOf(value) {
    if (typeof value === 'string') {
        // A summary may itself open with a bracket ("[spec] #1 ..."), so try the
        // whole text first and then what follows its first line.
        for (const json of [value, value.slice(value.indexOf('\n') + 1)]) {
            try {
                return payloadOf(JSON.parse(json));
            }
            catch {
                // not JSON from here
            }
        }
        return undefined;
    }
    if (Array.isArray(value)) {
        for (const v of value) {
            const inner = payloadOf(v);
            if (inner)
                return inner;
        }
        return undefined;
    }
    const obj = asObj(value);
    if (!obj)
        return undefined;
    if (typeof obj.ok === 'boolean')
        return obj;
    if (obj.type === 'text')
        return payloadOf(obj.text);
    if (obj.structuredContent !== undefined || Array.isArray(obj.content)) {
        return payloadOf(obj.structuredContent) ?? payloadOf(obj.content);
    }
    return obj;
}
function read(response) {
    const payload = payloadOf(response);
    const data = asObj(payload?.data) ?? payload ?? {};
    const record = asObj(data.record);
    return {
        // An MCP-level error ({isError: true, content: [...]}) may carry no `ok`.
        ok: asObj(response)?.isError === true ? false : typeof payload?.ok === 'boolean' ? payload.ok : undefined,
        data,
        id: num(record?.id),
        kind: str(record?.kind),
        title: str(record?.title),
        status: str(record?.status),
        action: str(data.action),
    };
}
/**
 * Applied links among these results. Inline results ({target_id,
 * relationship, direction, action}) leave out the written record, which is
 * `self`; reconcile results and link rows name both ends. A record linked to
 * itself is no link.
 */
function linksOf(results, self) {
    const links = [];
    for (const l of results) {
        if (l.error || !(l.action === 'created' || l.action === 'existing' || l.action === undefined))
            continue;
        if (l.relationship !== 'implements' && l.relationship !== 'blocks')
            continue;
        if (!isRecords(l.source_table) || !isRecords(l.target_table))
            continue;
        const near = num(l.source_id) ?? self;
        const far = num(l.target_id);
        const [source, target] = l.source_id === undefined && l.direction === 'incoming' ? [far, near] : [near, far];
        if (source !== undefined && target !== undefined && source !== target)
            links.push({ source, target, rel: l.relationship });
    }
    return links;
}
const CLOSED = new Set(['resolved', 'archived', 'inactive']);
/**
 * Whether a link settles the intent it points at, given what this session
 * knows of the record it comes from. `implements` follows the server's rule
 * for evidence (a spec never counts, planned work does not count yet), and is
 * stricter for a `work` record still `active`: that is progress, so the rest
 * is owed as an open task. `blocks` settles only while the task is open. A
 * record this session has neither written nor read with get_record gets the
 * benefit of the doubt: persist may link a record from an earlier session.
 */
function settles(rel, from = {}) {
    const { kind, status } = from;
    if (kind === 'spec' || kind === 'dream')
        return false;
    if (rel === 'blocks')
        return kind !== 'arch' && !(status !== undefined && CLOSED.has(status));
    if (status === undefined)
        return true;
    if (kind === 'todo' || kind === 'issue')
        return status === 'resolved';
    if (kind === 'arch')
        return status === 'resolved' || status === 'active';
    if (kind === 'work')
        return status !== 'active';
    return kind === undefined || status !== 'inactive';
}
/** Remember what a record is, so links from it can be judged now and after it changes. */
function see(st, id, record) {
    const { [String(id)]: before, ...rest } = st.seen ?? {};
    const known = Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined));
    // A record an intent link comes from is never dropped: unknown would count
    // for more than, say, work known to be in progress.
    const linked = new Set((st.intent_links ?? []).map((l) => String(l.source)));
    const others = Object.entries(rest);
    const kept = [...others.filter(([k]) => linked.has(k)), ...others.filter(([k]) => !linked.has(k)).slice(-199)];
    st.seen = Object.fromEntries([...kept, [String(id), { ...before, ...known }]]);
}
/** Add links to tracked intents and work out afresh which intents are settled. */
function settle(st, key, links) {
    const intentIds = new Set(readIntents(key).map((i) => i.id));
    const fresh = links.filter((l) => intentIds.has(l.target));
    const same = (a, b) => a.source === b.source && a.target === b.target && a.rel === b.rel;
    const all = [...(st.intent_links ?? []).filter((l) => !fresh.some((f) => same(f, l))), ...fresh];
    if (all.length === 0)
        return;
    st.intent_links = all;
    st.reconciled = [...new Set(all.filter((l) => settles(l.rel, st.seen?.[String(l.source)])).map((l) => l.target))];
}
const input = readStdin();
// PreToolUse(remember | upsert_record): note when the write was submitted. Prints nothing.
if (input.hook_event_name === 'PreToolUse') {
    const useId = typeof input.tool_use_id === 'string' ? input.tool_use_id : undefined;
    if (useId && /__(remember|upsert_record)$/.test(input.tool_name ?? '')) {
        updateState(sessionKey(input), (st) => {
            const kept = Object.entries(st.write_started ?? {}).slice(-49);
            st.write_started = Object.fromEntries([...kept, [useId, Date.now()]]);
        });
    }
    process.exit(0);
}
const match = /^mcp__[A-Za-z0-9_]+__(remember|upsert_record|get_record|reconcile|upsert_link|upsert_project|subscribe_project|poll_subscriptions)$/.exec(input.tool_name ?? '');
if (match) {
    const op = match[1];
    const key = sessionKey(input);
    const toolInput = input.tool_input ?? {};
    const found = read(input.tool_response);
    const project = asObj(found.data.project);
    const failed = found.ok === false;
    if (op === 'upsert_project' && !failed) {
        const id = parseProjectId({ project });
        const name = str(project?.name) ?? str(toolInput.name);
        if (id !== undefined) {
            updateState(key, (st) => {
                st.project_id = id;
                if (name)
                    st.project_name = name;
                if (name && st.subscribed_project_id === id)
                    st.subscribed_project_name = name;
            });
        }
    }
    else if (op === 'subscribe_project' && !failed) {
        const pid = num(asObj(found.data.subscription)?.project_id) ?? num(toolInput.project_id);
        if (pid !== undefined) {
            updateState(key, (st) => {
                st.subscribed_project_id = pid;
                // The name is only known when the model just bound this same project.
                st.subscribed_project_name = st.project_id === pid ? st.project_name : undefined;
            });
        }
    }
    else if (op === 'poll_subscriptions' && !failed) {
        const own = readState(key).written_ids ?? [];
        if (own.length > 0 && Array.isArray(found.data.results))
            retireOwnIds(key, consumedOwnIds(found.data, own));
    }
    else if (op === 'reconcile' && !failed) {
        // Links and status updates each fail on their own; only applied ones
        // count. A status is not evidence, but it can change what a link is worth:
        // a gap closed without the work being linked leaves the intent owed.
        updateState(key, (st) => {
            for (const u of list(found.data.status_updates_applied)) {
                const id = num(u.id);
                if (id !== undefined && (u.action === 'updated' || u.action === 'unchanged'))
                    see(st, id, { status: str(u.status) });
            }
            settle(st, key, linksOf(list(found.data.links_applied)));
        });
    }
    else if (op === 'upsert_link' && !failed) {
        // The response carries the link, else trust the input on success. Only a
        // record-to-record link can cover an intent (a project id can collide
        // numerically).
        const link = asObj(found.data.link) ?? toolInput;
        if (isRecords(toolInput.source_table) && isRecords(toolInput.target_table)) {
            updateState(key, (st) => settle(st, key, linksOf([link])));
        }
    }
    else if (op === 'get_record' || op === 'remember' || op === 'upsert_record') {
        const via = op === 'get_record' ? 'consulted' : 'written';
        const id = found.id ?? (typeof toolInput.id === 'number' ? toolInput.id : undefined);
        // A read carries no kind in its input; only trust the response for consulted entries.
        const kind = found.kind ?? (via === 'written' ? str(toolInput.kind) : undefined);
        const title = found.title ?? (typeof toolInput.title === 'string' ? toolInput.title : `record ${id}`);
        if (id !== undefined && !failed && isIntentKind(kind)) {
            appendIntent(key, { id, kind, title, action: found.action, via });
        }
        const status = found.status ?? (via === 'written' ? str(toolInput.status) : undefined);
        if (via === 'consulted' && !failed && id !== undefined) {
            updateState(key, (st) => {
                see(st, id, { kind, status });
                settle(st, key, []);
            });
        }
        if (via === 'written' && !failed) {
            updateState(key, (st) => {
                const useId = typeof input.tool_use_id === 'string' ? input.tool_use_id : undefined;
                const started = useId ? st.write_started?.[useId] : undefined;
                if (useId && st.write_started)
                    delete st.write_started[useId];
                if (id !== undefined)
                    st.written_ids = [...new Set([...(st.written_ids ?? []), id])].slice(-200);
                // Speculative dream writes do not summarize session code work: keep them in
                // written_ids, but do not advance persisted_at/covered_until or outcomes.
                if (!isIntentKind(kind) && kind !== 'dream') {
                    st.persisted_at = Date.now();
                    // What this write proves is persisted depends on who wrote it. The
                    // main agent writes knowing everything up to the moment it made
                    // the call (noted by this hook's PreToolUse run; an Edit issued
                    // in the same batch may land before the write returns). A
                    // documenter knows only what it was told at launch and may still
                    // fail part-way, so its run is credited when it ends cleanly (see
                    // subagent-stop). Any other subagent proves nothing.
                    // No submission time on file for an identified call (evicted, or
                    // its PreToolUse run was lost): credit nothing rather than guess.
                    // Credit needs proof of a save: the record in the response, not
                    // just the absence of an error flag.
                    const saved = found.id !== undefined;
                    if (!saved) {
                        // nothing proven
                    }
                    else if (!input.agent_id) {
                        if (started !== undefined)
                            coverUntil(st, started);
                        else if (!useId)
                            coverUntil(st, st.persisted_at);
                    }
                    else if (isDocumenter(input.agent_type)) {
                        const run = st.documenters?.[input.agent_id];
                        if (run)
                            run.wrote = true;
                    }
                    if (id !== undefined && typeof kind === 'string') {
                        const rest = (st.outcomes ?? []).filter((o) => o.id !== id);
                        st.outcomes = [...rest, { id, kind, title: String(title).slice(0, 160) }].slice(-20);
                    }
                }
                if (id !== undefined)
                    see(st, id, { kind, status });
                // The write is registered as intent by now, so a spec saved with an
                // implemented_by link to its outcome is covered by that same call.
                settle(st, key, linksOf(list(found.data.links), id));
            });
        }
    }
}
//# sourceMappingURL=reqall-track.js.map
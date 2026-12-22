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
 *   reconciles it the same way. A status change made by reconcile does not:
 *   a status is not evidence.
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
 * The MCP tool response reaches hooks either as a content-block array
 * ([{type:'text', text:'{...}'}]) or as a parsed object, so the record is
 * located by walking every string/object in the payload.
 */
import { appendIntent, consumedOwnIds, coverUntil, isDocumenter, isIntentKind, parseProjectId, readIntents, readState, readStdin, retireOwnIds, sessionKey, updateState, } from './common.js';
const isRecords = (table) => table === undefined || table === 'records';
function walk(value, found, depth = 0) {
    if (depth > 8 || value === null || value === undefined)
        return;
    if (typeof value === 'string') {
        const t = value.trim();
        if (t.startsWith('{') || t.startsWith('[')) {
            try {
                walk(JSON.parse(t), found, depth + 1);
            }
            catch {
                // not JSON — ignore
            }
        }
        return;
    }
    if (Array.isArray(value)) {
        for (const v of value)
            walk(v, found, depth + 1);
        return;
    }
    if (typeof value === 'object') {
        const obj = value;
        if (typeof obj.ok === 'boolean' && found.ok === undefined)
            found.ok = obj.ok;
        // An MCP-level error ({isError: true, content: [...]}) carries no `ok`.
        if (obj.isError === true)
            found.ok = false;
        if (typeof obj.action === 'string' && found.action === undefined)
            found.action = obj.action;
        const rec = obj.record;
        if (rec && typeof rec === 'object') {
            const r = rec;
            if (typeof r.id === 'number')
                found.id = r.id;
            if (typeof r.kind === 'string')
                found.kind = r.kind;
            if (typeof r.title === 'string')
                found.title = r.title;
        }
        if (obj.project && typeof obj.project === 'object' && !found.project)
            found.project = obj.project;
        if (obj.subscription && typeof obj.subscription === 'object' && !found.subscription) {
            found.subscription = obj.subscription;
        }
        if (Array.isArray(obj.results) && found.poll === undefined)
            found.poll = obj;
        // Inline results ({target_id, relationship, direction, action}) leave out
        // the written record; reconcile results and link rows name both ends.
        if (typeof obj.target_id === 'number' && obj.relationship !== undefined) {
            const applied = (obj.action === 'created' || obj.action === 'existing' || obj.action === undefined) && !obj.error;
            const covering = obj.relationship === 'implements' || obj.relationship === 'blocks';
            if (applied && covering && isRecords(obj.source_table) && isRecords(obj.target_table)) {
                if (typeof obj.source_id === 'number')
                    found.links.push({ source: obj.source_id, target: obj.target_id });
                else if (obj.direction === 'incoming')
                    found.links.push({ source: obj.target_id });
                else
                    found.links.push({ target: obj.target_id });
            }
        }
        for (const v of Object.values(obj))
            walk(v, found, depth + 1);
    }
}
/**
 * Tracked intents these links cover. `self` stands in for the end an inline
 * result leaves out. An intent is covered by an outcome only, so a record
 * linked to itself, or one intent implementing another (a spec under an
 * arch), covers nothing.
 */
function coveredIntents(key, links, self) {
    const intentIds = new Set(readIntents(key).map((i) => i.id));
    const covered = links
        .map((l) => ({ source: l.source ?? self, target: l.target ?? self }))
        .filter((l) => l.source !== l.target && !(l.source !== undefined && intentIds.has(l.source)))
        .map((l) => l.target)
        .filter((t) => t !== undefined && intentIds.has(t));
    return [...new Set(covered)];
}
function markReconciled(key, covered) {
    if (covered.length === 0)
        return;
    updateState(key, (st) => {
        st.reconciled = [...new Set([...(st.reconciled ?? []), ...covered])];
    });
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
    const found = { links: [] };
    walk(input.tool_response, found);
    const failed = found.ok === false;
    if (op === 'upsert_project' && !failed) {
        const id = parseProjectId({ project: found.project });
        const name = typeof found.project?.name === 'string' ? found.project.name : typeof toolInput.name === 'string' ? toolInput.name : undefined;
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
        const pid = typeof found.subscription?.project_id === 'number'
            ? found.subscription.project_id
            : typeof toolInput.project_id === 'number'
                ? toolInput.project_id
                : undefined;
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
        if (own.length > 0 && found.poll !== undefined)
            retireOwnIds(key, consumedOwnIds(found.poll, own));
    }
    else if (op === 'reconcile' && !failed) {
        // Only links the server reports as applied count: each can fail on its own.
        markReconciled(key, coveredIntents(key, found.links));
    }
    else if (op === 'upsert_link' && !failed) {
        // The response carries the link, else trust the input on success. Only a
        // record-to-record link can cover an intent (a project id can collide
        // numerically).
        const rel = toolInput.relationship;
        const wellFormed = isRecords(toolInput.source_table) && isRecords(toolInput.target_table);
        const fromInput = typeof toolInput.target_id === 'number' && (rel === 'implements' || rel === 'blocks')
            ? [{ source: typeof toolInput.source_id === 'number' ? toolInput.source_id : undefined, target: toolInput.target_id }]
            : [];
        if (wellFormed)
            markReconciled(key, coveredIntents(key, found.links.length > 0 ? found.links : fromInput));
    }
    else if (op === 'get_record' || op === 'remember' || op === 'upsert_record') {
        const via = op === 'get_record' ? 'consulted' : 'written';
        const id = found.id ?? (typeof toolInput.id === 'number' ? toolInput.id : undefined);
        // A read carries no kind in its input; only trust the response for consulted entries.
        const kind = found.kind ?? (via === 'written' ? toolInput.kind : undefined);
        const title = found.title ?? (typeof toolInput.title === 'string' ? toolInput.title : `record ${id}`);
        if (id !== undefined && !failed && isIntentKind(kind)) {
            appendIntent(key, { id, kind, title, action: found.action, via });
        }
        if (via === 'written' && !failed) {
            // Read after the write itself is registered, so a spec saved with an
            // implemented_by link to its outcome is covered by that same call.
            const covered = coveredIntents(key, found.links, id);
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
                if (covered.length > 0)
                    st.reconciled = [...new Set([...(st.reconciled ?? []), ...covered])];
            });
        }
    }
}
//# sourceMappingURL=reqall-track.js.map
#!/usr/bin/env node
/**
 * Stop: block turn completion when work is owed to Reqall, then verify it.
 *
 * A block is a request, not enforcement — the model can answer "Nothing to
 * persist." — so the hook blocks only on evidence that something is unsaved,
 * and stays quiet when the tracker has already seen the work reach Reqall.
 *
 * First pass (stop_hook_active false):
 * - Written intent with no outcome linked to it blocks, on
 *   REQALL_PERSIST_INTERVAL_MIN (default 30).
 * - Recorded tool or subagent activity blocks on the same interval, unless
 *   - it is covered: an outcome record was written that accounts for it
 *     (`covered_until`, set by reqall-track and subagent-stop). The marker
 *     clears and the turn ends; or
 *   - a reqall-documenter launched after the last activity is still running.
 *     The turn ends and the marker stays, so the next Stop checks what the
 *     documenter did.
 *   A documenter's record covers only what preceded its launch: edits made
 *   while it ran still block.
 * - No activity and no owed intent: silent, unless
 *   REQALL_IDLE_PERSIST_INTERVAL_MIN is set above 0 (default 0), which
 *   blocks chat-only sessions on that interval.
 *
 * The block names the outcome records this session already wrote, so persist
 * updates them by id rather than writing the same work twice.
 *
 * Verification pass (stop_hook_active true, after our own block): the
 * activity marker clears; written intents that reqall-track saw covered by
 * an outcome record's implements/blocks link clear too. Uncovered written
 * intents re-block once more, naming them; after that they stay on file so
 * the next Stop lists them again instead of silently forgetting the work.
 */
import { DOCUMENTER_GRACE_MS, clearMarker, fmtIntent, intentContext, outcomeContext, intervalEnv, isWritten, projectName, readIntents, readMarker, readState, readStdin, sessionKey, sessionLabel, throttle, touchThrottle, updateState, writeIntents, } from './common.js';
const input = readStdin();
const sessionId = sessionKey(input);
const activityKey = `activity-${sessionId}`;
const persistKey = `persist-${sessionId}`;
const intentKey = sessionId;
function block(reason) {
    process.stdout.write(JSON.stringify({ decision: 'block', reason }));
}
if (!input.stop_hook_active) {
    const name = projectName(input);
    const intents = readIntents(intentKey);
    const state = readState(sessionId);
    const reason = `[reqall] Unpersisted work: run the reqall:persist skill with project_name="${name}" ` +
        `before finishing (Reqall writes carry session_id="${sessionLabel(input)}" where the ` +
        `schema lists it). If none of it merits a record, say "Nothing to persist." and finish.` +
        outcomeContext(state) +
        intentContext(intents);
    const activity = readMarker(activityKey);
    const reconciled = new Set(state.reconciled ?? []);
    // Intent written this session is persistable work even without file edits;
    // merely consulting existing specs is not.
    const owed = intents.filter((i) => isWritten(i) && !reconciled.has(i.id));
    const covered = activity > 0 && (state.covered_until ?? 0) >= activity;
    const now = Date.now();
    const documenterRunning = Object.values(state.documenters ?? {}).some((run) => !run.done && run.at >= activity && now - run.at < DOCUMENTER_GRACE_MS);
    // Intent-only turn whose every written intent already has a linked outcome.
    const intentsSettled = activity === 0 && intents.some(isWritten);
    if (owed.length === 0 && (covered || intentsSettled)) {
        // Everything the session did is on record: same clean-up as a verified
        // block, and the cooldown starts so an idle block cannot follow at once.
        // Dropping the reconciled marks matters: a spec rewritten in a later turn
        // must be owed again, not remembered as already linked.
        clearMarker(activityKey);
        touchThrottle(persistKey);
        if (intents.length > 0)
            writeIntents(intentKey, []);
        updateState(sessionId, (st) => {
            delete st.block_at;
            delete st.reblocked;
            delete st.reconciled;
            delete st.intent_links;
        });
    }
    else if (owed.length === 0 && activity > 0 && documenterRunning) {
        // Persisting is in progress. Leave the marker: the next Stop finds the
        // activity covered, or blocks if the documenter wrote nothing.
    }
    else if (activity > 0 || owed.length > 0) {
        const interval = intervalEnv('REQALL_PERSIST_INTERVAL_MIN', 30);
        if (throttle(persistKey, interval)) {
            updateState(sessionId, (st) => {
                st.block_at = Date.now();
                st.reblocked = false;
            });
            block(reason);
        }
    }
    else {
        const idleInterval = intervalEnv('REQALL_IDLE_PERSIST_INTERVAL_MIN', 0);
        if (idleInterval > 0 && throttle(persistKey, idleInterval)) {
            block(reason);
        }
    }
}
else {
    const st = readState(sessionId);
    // Only verify a block this hook issued; another Stop hook may have blocked.
    if (st.block_at) {
        clearMarker(activityKey);
        const intents = readIntents(intentKey);
        const reconciled = new Set(st.reconciled ?? []);
        const uncovered = intents.filter((i) => isWritten(i) && !reconciled.has(i.id));
        if (uncovered.length > 0 && !st.reblocked) {
            updateState(sessionId, (s) => (s.reblocked = true));
            const persisted = (st.persisted_at ?? 0) >= st.block_at;
            block(`[reqall] Persist ran but no outcome record links to ${uncovered.map(fmtIntent).join('; ')}. ` +
                (persisted
                    ? `Link the existing work/todo record to it: reconcile with links: [{source_id: <record id>, target_id: ` +
                        `<intent id>, relationship: "implements" | "blocks"}], or on an older server upsert_record (id + links). `
                    : `Write the session's work record (remember, else upsert_record) with links: [{target_id: <intent id>, relationship: "implements"}], ` +
                        `or a todo/open gap with relationship "blocks". `) +
                `A work record still active is progress, not an outcome: resolve it if the work is finished, else add the todo. ` +
                `If genuinely nothing was done toward this intent, say so and finish.`);
        }
        else {
            // Keep only what is still owed; covered and consulted entries are done.
            writeIntents(intentKey, uncovered);
            updateState(sessionId, (s) => {
                delete s.block_at;
                delete s.reblocked;
                delete s.reconciled;
                // A link to an intent still owed may yet settle it, for example when
                // the active work record it comes from is resolved in a later turn.
                const owedIds = new Set(uncovered.map((i) => i.id));
                s.intent_links = (s.intent_links ?? []).filter((l) => owedIds.has(l.target));
            });
        }
    }
}
//# sourceMappingURL=stop.js.map
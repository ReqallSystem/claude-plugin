#!/usr/bin/env node
/**
 * SubagentStart (reqall-documenter): note when a documenter was launched.
 *
 * The documenter works from the summary it is given at launch, so a record
 * it writes covers the session's activity only up to this moment. The Stop
 * hook compares this time with the last activity to decide whether anything
 * is still owed. Side-effect only; prints nothing.
 */
import { DOCUMENTER_GRACE_MS, isDocumenter, readStdin, sessionKey, updateState } from './common.js';
const input = readStdin();
if (isDocumenter(input.agent_type) && input.agent_id) {
    const id = input.agent_id;
    const now = Date.now();
    updateState(sessionKey(input), (st) => {
        const kept = Object.entries(st.documenters ?? {}).filter(([, run]) => now - run.at < 3 * DOCUMENTER_GRACE_MS);
        st.documenters = Object.fromEntries([...kept.slice(-19), [id, { at: now }]]);
    });
}
//# sourceMappingURL=subagent-start.js.map
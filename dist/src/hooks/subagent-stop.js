#!/usr/bin/env node
/**
 * SubagentStop: record session activity so the Stop hook uses the active
 * persist cadence — subagent output (plans, findings) is persistable work.
 *
 * The reqall-documenter is the exception: it is the persist step, not work.
 * Its end is marked on its run entry, and a clean finish — a final
 * `Documented:` line after a write, or a final "Nothing to document." — counts as
 * coverage of everything before its launch.
 *
 * Side-effect only: per current hook docs, SubagentStop JSON output cannot
 * inject context into the parent conversation, so this hook prints nothing.
 */
import { coverUntil, isDocumenter, readStdin, sessionKey, touchMarker, updateState } from './common.js';
const input = readStdin();
if (isDocumenter(input.agent_type)) {
    const id = input.agent_id;
    const last = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '';
    if (id) {
        updateState(sessionKey(input), (st) => {
            const run = st.documenters?.[id];
            if (!run)
                return;
            run.done = true;
            // Credit the run only when it ended cleanly: its fixed closing line
            // after a write the tracker saw, or a final "Nothing to document.".
            // A run that hit an error or its turn limit says neither, and a
            // message that merely mentions a phrase proves nothing.
            const lines = last.split('\n').map((l) => l.trim()).filter(Boolean);
            const final = lines[lines.length - 1] ?? '';
            const skipped = final === 'Nothing to document.';
            // The agent ends on `Documented:` only when every item was saved, and
            // on `Incomplete:` otherwise, so the last line is the verdict.
            const documented = run.wrote === true && /^Documented: #\d+/.test(final);
            if (skipped || documented)
                coverUntil(st, run.at);
        });
    }
}
else {
    touchMarker(`activity-${sessionKey(input)}`);
}
//# sourceMappingURL=subagent-stop.js.map
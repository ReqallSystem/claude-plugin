#!/usr/bin/env node
/**
 * SessionStart: bootstrap Reqall project context once per session (and again
 * after compaction, where the subscription already exists and is skipped).
 */
import { apiKey, attributionNote, emitContext, machineProjectName, projectName, readState, readStdin, sessionKey, subscriptionStale } from './common.js';
const input = readStdin();
const sessionId = sessionKey(input);
const name = projectName(input);
const st = readState(sessionId);
// In API-key mode the UserPromptSubmit hook subscribes and polls on its own;
// otherwise the model must create the subscription so later prompts can poll.
// A subscription bound under a different project (the selection changed
// before compaction) is released and replaced rather than kept.
const stale = subscriptionStale(st, name);
const subscribe = apiKey()
    ? ''
    : stale
        ? `(4) unsubscribe_project with project_id=${st.subscribed_project_id} and subscriber="${sessionId}" ` +
            (st.subscribed_project_name === undefined
                ? `(project name unknown), then subscribe_project `
                : `(bound to "${st.subscribed_project_name}", no longer this session's project), then subscribe_project `) +
            `with the new project_id and subscriber="${sessionId}" so later turns poll the right project. `
        : st.subscribed_project_id !== undefined
            ? ''
            : `(4) subscribe_project with that project_id and subscriber="${sessionId}" so later turns can poll ` +
                `for changes made by other sessions. `;
emitContext('SessionStart', `[reqall] Invoke the reqall:context skill with project_name=${name}: ` +
    `(1) upsert the project using EXACTLY name="${name}", ` +
    `(2) recall context relevant to the user's task (recall when the server offers it; otherwise search, ` +
    `with include_body=true when the search schema lists it), ` +
    `(3) list unfinished work for this project (unfinished when the server offers it; otherwise open records), ` +
    `and its procedures (kind=proc) when the server offers that kind. ` +
    subscribe +
    `Skip the implications check unless the task changes existing tracked work. ` +
    `If the Reqall tools are missing or fail, carry on with the task and tell the user that memory was not used. ` +
    `Reserved routing: machine-specific config/fixes -> "${machineProjectName()}", ` +
    `account-wide preferences/conventions -> ".user". session_id="${sessionId}". ` +
    attributionNote(input));
//# sourceMappingURL=session-start.js.map
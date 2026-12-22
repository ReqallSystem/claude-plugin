---
name: context
description: Initialize project and gather relevant context from the Reqall knowledgebase
when_to_use: At session start or before beginning a task, to load project memory — triggered automatically by the SessionStart hook
allowed-tools:
  - mcp__plugin_reqall_reqall__upsert_project
  - mcp__plugin_reqall_reqall__search
  - mcp__plugin_reqall_reqall__list_records
  - mcp__plugin_reqall_reqall__get_record
  - mcp__plugin_reqall_reqall__impact
  - mcp__plugin_reqall_reqall__subscribe_project
  - mcp__plugin_reqall_reqall__poll_subscriptions
  - mcp__plugin_reqall_reqall__list_subscriptions
  - mcp__plugin_reqall_reqall__remember
  - mcp__plugin_reqall_reqall__upsert_record
  - mcp__plugin_reqall_reqall__list_links
  - mcp__plugin_reqall_reqall__recall
  - mcp__plugin_reqall_reqall__unfinished
  - mcp__plugin_reqall_reqall__implications
  - mcp__Reqall__upsert_project
  - mcp__Reqall__search
  - mcp__Reqall__list_records
  - mcp__Reqall__get_record
  - mcp__Reqall__impact
  - mcp__Reqall__subscribe_project
  - mcp__Reqall__poll_subscriptions
  - mcp__Reqall__list_subscriptions
  - mcp__Reqall__remember
  - mcp__Reqall__upsert_record
  - mcp__Reqall__list_links
  - mcp__Reqall__recall
  - mcp__Reqall__unfinished
  - mcp__Reqall__implications
---

# Gather Context

Load project context from Reqall before starting work.

## Session attribution

The hook message carries a write-attribution label of the form
`session_id="claude:<session id>"`. Pass it as the `session_id` argument on
every Reqall write tool call whose schema lists that argument —
`remember`, `reconcile`, `upsert_record`, `upsert_link`, `delete_record`,
`delete_link`, `sleep_apply`, `merge_projects`; inline `links` ride along with
the record write that carries them.
Omit it when the tool schema has no `session_id` argument (older server); never
send unsupported fields. It is correlation metadata so subscription polls can
tell this session's writes from another session of the same account: it grants
nothing, proves nothing, and is not the subscription `subscriber` label.

## Project identity

Preserve explicit operation arguments (including a SLEEP target). Otherwise the
hook-provided `project_name` or delegated binding is authoritative: reuse its exact
identity through recall, work, persistence, and verification; do not re-derive it.
With no supplied binding, automatic discovery uses this order:

1. Nonempty trimmed `REQALL_PROJECT_NAME` (no additional host setting).
2. Network Git `origin` (HTTP(S), SSH, Git, or SCP): remove trailing slashes and
   terminal `.git`, retain the final two path segments, including nested namespaces.
   Local paths and `file:` remotes fall through.
3. Explicit user `project_name`/`project` label with `:` or `=`, or the retained
   session selection. Single/double/backtick quotes are supported; strip sentence
   punctuation only from unquoted values. Incidental paths, URLs, examples in
   synthetic/ASYNC reports, and arbitrary slash tokens are not selections.
4. Nearest valid ancestor `.reqall.yml`, then `.reqall.yaml` identity.
5. Nearest valid package identity: `package.json`, `go.mod`, then `Cargo.toml`
   at each directory before moving upward.
6. Exact POSIX cwd-relative path within `REQALL_WORKSPACE_ROOT` or the nearest
   ancestor regular `.reqall-workspace` marker.
7. `.machine/<short-lower-hostname>/<os-user>`; never an unconstrained cwd basename.
   Use the OS account, not `USER`/`USERNAME`. `REQALL_MACHINE_NAME` replaces the
   whole hostname segment (sanitize/lowercase, preserving override dots).

Metadata readers accept regular UTF-8 files at most 64 KiB and skip malformed,
unreadable, oversized, unsupported, or non-string values. Search ancestors only
through the known containing workspace root (inclusive), otherwise filesystem
root. YAML supports simple top-level string `project` (`name` alias), matched
quotes and comments, not complex YAML, ambiguous duplicates, or plain numeric,
boolean/null values. Package JSON accepts a string name and removes `@` only for
a valid npm scope; Go retains the complete declared module including domain and
version; Cargo accepts only a simple quoted `[package]` name, not bin/dependency
names. Automatic identifiers allow ASCII letters/digits, `_`, `-`, `.` in
slash-separated segments; reject absolute, drive/UNC, backslash, tilde, empty,
`.` and `..` segments rather than repairing them. Explicit names retain historical
spelling apart from outer whitespace; intentional metadata such as `src` is valid.

Resolve filesystem paths before workspace containment checks (including symlinks).
Relative roots resolve from cwd; `~/` expands to the current home. An invalid or
non-containing explicit root does not fall back to a marker. Cwd equal to root
has no relative identity. Preserve every relative segment, including `src`/`work`.
Account-wide preferences may deliberately route to `.user`, and machine-specific
work to the machine project. Do not migrate or rename existing records.

## Steps

1. **Identify the project** — Use the Project identity policy above, preserving
   an explicit operation argument or authoritative hook binding. Call
   `reqall:upsert_project` with that exact name to get the `project_id`.

2. **Ensure the project exists** — Call `reqall:upsert_project` with the
   project name. Note the returned `project_id`.

3. **Recall relevant context** — When the server offers `reqall:recall`,
   call it with a natural language query derived from the user's prompt or
   task description and the project name as `project_name`. One call returns
   the best matches with their bodies and the records each is linked to. It
   leaves out superseded (`archived`) and cancelled (`inactive`) records, and
   returns nothing when nothing is relevant: say so and proceed, do not
   retry with `search` to force a result. If the result has
   `project.found: false`, the name matched no readable project: check the
   name before trusting records from other projects.

   When `reqall:recall` is not offered (older server), call `reqall:search`
   with the same query and `project_name`. When the tool schema lists them
   (older servers do not), pass `include_body: true` with a `max_body_chars`
   budget so the bodies come back with the results, and `status` (for
   example `status: "open"`) when only records in one lifecycle state matter.

4. **List unfinished work** — When the server offers `reqall:unfinished`,
   call it with the `project_id`. One call returns, most pressing first:
   records blocking other work, blocked records, open issues, todos and
   specs, work in progress and open tests, then specs marked done that have
   no implementation, no test or an open blocker.

   When `reqall:unfinished` is not offered (older server), call
   `reqall:list_records` with the `project_id` and `status: "open"` to
   surface active issues, specs, and todos.

5. **List procedures** — A procedure (`kind: "proc"`) is how a recurring
   action is done in this project: releasing, migrating, adding a
   dependency. Call `reqall:list_records` with the `project_id` and
   `kind: "proc"`, no status filter, and pass over any that are `inactive`
   or `archived`; if `total` exceeds the page, fetch the rest with `offset`.
   When one covers the task, call `reqall:get_record` and follow its steps.
   If the work shows a step is wrong or missing, correct the procedure with
   `reqall:remember` (or `reqall:upsert_record` on an older server; pass its
   `id`) before finishing. Skip this step
   when the `kind` enum in the tool schema does not list `proc` (older
   server).

6. **Subscribe once** — When the hook message includes a `subscribe_project`
   step (OAuth sessions), call `reqall:subscribe_project` with the
   `project_id` and `subscriber` set to the `session_id` from the hook
   message. Each session keeps its own cursor; a new subscription starts at
   the current head, so nothing is replayed. Skip when the message omits
   the step (already subscribed, or the hook polls on its own with an API
   key). If the tool does not exist, the server predates subscriptions —
   say nothing and continue.

7. **Check implications (if relevant)** — If the task involves changing an
   existing record or component, find what the change touches. When the
   server offers `reqall:implications`, call it with the record's id: it
   returns what is `affected` (what implements it, tests it, is blocked by it
   or is contained in it), what it is `governed_by` (what it implements,
   tests, is blocked by or is part of), and `see_also` (records only related
   to it).

   When `reqall:implications` is not offered (older server), call
   `reqall:impact` with the relevant entity. Pass `direction: "semantic"`
   when the tool schema lists it: from a spec it follows what implements it,
   tests it, is blocked by it or is contained in it, and lists records only
   related to it one hop out without following them further, where the
   default follows outgoing links only. Skip this step for new work or simple
   questions.

8. **Present context** — Summarize findings concisely:
   - Relevant records from recall or search
   - Open items for this project
   - Procedures that cover the task
   - Impact analysis results (if run)

   Call `reqall:get_record` for full details on any records that look
   particularly relevant, but only when the whole body did not come back:
   the result has `body_truncated: true` or no `body`.

9. **Hand off to intent (if scope is agreed)** — If the task has agreed
   scope — a plan was accepted, or the user asked for a specific,
   non-trivial change — invoke `reqall:intend` before the first edit so the
   spec/arch record for what is to be exists and is linked. For chores,
   questions, and single-file fixes, skip this.

## When Reqall Is Unavailable

If the Reqall tools are missing or a call fails, carry on with the task and
tell the user that memory was not used. Do not retry in a loop, and do not
describe the project's memory as if it had been read.

## When to Skip Steps

- Simple question or chat (no coding task): only run step 3 (recall, or search).
- Recall or search returns nothing: say so and proceed — the project may be new.
- Nothing unfinished: skip step 4 output.
- No procedures: skip step 5 output.

## Subscribed Updates

Each later prompt, the UserPromptSubmit hook either injects
`## Reqall updates since last turn` (API-key mode: the hook polled) or asks
you to call `reqall:poll_subscriptions` with `subscriber=<session_id>` and
the project id (OAuth mode). Events are records changed by other sessions,
teammates, or SLEEP; treat them as background context and fetch with
`reqall:get_record` before relying on one. Suppress an event only when
`actor=self` **and** its `session_id` equals this session's attribution label
(see above); keep events with a null or different label, including another
session's edits to records this session wrote. Only when events carry no
`session_id` field at all (older server) fall back to skipping `actor=self`
events for records this session wrote. `reqall:list_subscriptions` shows
pending counts; during a long task, `poll_subscriptions` again to drain more.

## Automatic Per-File Search

The PreToolUse hook instructs Claude to call `reqall:search` with the file
path before a Write, Edit, or NotebookEdit (once per file within
`REQALL_FILE_INTERVAL_MIN`), with `include_body: true` and
`max_body_chars: 2000` when the tool schema lists them. Use `search` there even
when `recall` is offered: a file path or exact identifier is a weak match by
meaning, and `recall` returns nothing for weak matches. This supplements the broad
search done here by surfacing file-specific records (specs, issues,
decisions) at the moment of modification.

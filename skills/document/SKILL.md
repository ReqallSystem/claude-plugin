---
name: document
description: Document a single work item by upserting a record and any related links to Reqall
when_to_use: Used by the reqall-documenter background agent to incrementally persist work after tool use; lighter-weight than persist
user-invocable: false
allowed-tools:
  - mcp__plugin_reqall_reqall__upsert_project
  - mcp__plugin_reqall_reqall__recall
  - mcp__plugin_reqall_reqall__search
  - mcp__plugin_reqall_reqall__remember
  - mcp__plugin_reqall_reqall__upsert_record
  - mcp__plugin_reqall_reqall__reconcile
  - mcp__plugin_reqall_reqall__upsert_link
  - mcp__plugin_reqall_reqall__get_record
  - mcp__plugin_reqall_reqall__list_links
  - mcp__Reqall__upsert_project
  - mcp__Reqall__recall
  - mcp__Reqall__search
  - mcp__Reqall__remember
  - mcp__Reqall__upsert_record
  - mcp__Reqall__reconcile
  - mcp__Reqall__upsert_link
  - mcp__Reqall__get_record
  - mcp__Reqall__list_links
---

# Document Work Item

Called by a background sub-agent after a tool use to incrementally persist
work as it happens. This is lighter-weight than the full `reqall:persist`
skill — it documents a single tool action rather than an entire session.

## When to Skip

Do **not** create a record if the tool use was:
- A read-only operation (reading files, searching, listing)
- A trivial or failed command (e.g. `ls`, `pwd`, a no-op edit) — a failed
  command is not completed work, though a useful diagnosis of the failure
  may still merit an `issue` or `info` record
- A test run that produced no new findings
- Successful Git bookkeeping — `git add`/`commit`/`push`/`fetch`/`pull` or
  `gh pr create`/`merge` — for work that is already documented; the hooks do
  not count it as activity, and neither should you
- A formatting-only change with no semantic impact

Only document **meaningful** work: file creation, substantive edits,
build/deploy commands, database migrations, configuration changes, etc.

## Classification Table

| Work type                          | kind    | status   |
|------------------------------------|---------|----------|
| Bug fix                            | issue   | resolved |
| New bug discovered (not yet fixed) | issue   | open     |
| Completed task                     | todo    | resolved |
| New task identified (not yet done) | todo    | open     |
| Architectural change or decision   | arch    | resolved |
| New or updated specification       | spec    | open     |
| Test scenario added                | test    | open     |
| Progress on a larger task (a step, not a standalone deliverable) | work | active |
| Procedure: the steps for a recurring action (how to release, migrate, add a dependency) | proc | active |
| Durable reference note: fact or convention that fits no other kind | info | active |
| Trivial / no-op                    | --      | skip     |
| Git bookkeeping only (commit, push, PR create/merge) | -- | skip |

Most incremental tool activity is **progress**, not a finished deliverable.
Record it as `work` — and prefer updating the session's existing `work`
record (found via search in step 3) over creating one per tool use. Work
records are ephemeral: SLEEP promotes their durable content and deletes the
log. Use `todo/resolved` only for a discrete task that is genuinely complete.

Write a `proc` record as numbered steps or pseudocode, one action per
record. Search for an existing procedure first and update it instead of
writing a second one; when the work showed a step of an existing procedure
is wrong, correct that record; set one `inactive` when it no longer
applies. When the `kind` enum in the tool schema does not list `proc`
(older server), save the note as `info` instead.

## Title Conventions

Prefix titles to aid scanning:
- Issues: `BUG:`, `TASK:`, `BLOCKER:`
- Specs: `ARCH:`, `API:`, `AUTH:`, `DATA:`, `UI:`
- Features: `FEAT:`, `REFACTOR:`
- Procedures: `PROC:`
- Work logs: `WORK:`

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

## Automatic redaction

The server replaces values that look like secrets or personal data (API keys,
tokens, private keys, connection strings, card and government id numbers,
email addresses, phone numbers, IP addresses) with a placeholder such as
`[redacted:github_token]` before it saves a record. Any other long
random-looking string (a base64 blob, a generated id or token) becomes
`[redacted:high_entropy]`; file paths are left alone. Nothing is reported when
this happens, and the record is saved and searchable as usual. A placeholder
in a saved record is expected: do not resend or reword the record to get the
value stored. Write records so they make sense without such values.

## Duplicate check

Creating a record (`remember` or `upsert_record` without `id`) never overwrites
another one.
The server compares the new record with those of the same project and kind:

- **Same title and body as an existing record**: that record is returned with
  `action: "deduplicated"`. Its text was not touched, but a `status` you sent
  replaces the one it had, and each of your `links` is tried and reports its own
  result. Treat the record as saved, check the links, and do not send a repeat
  with a status you do not mean.
- **A look-alike exists** (same title, or similar content): the call fails
  with code `duplicate_candidate`. **Nothing was saved and no links were
  applied.** The error lists the candidates (`id`, `title`, `status`,
  `similarity`, `written_by_this_session`, `excerpt`). Decide, then resend:
  - It is the same item (for example a record this session's documenter just
    wrote): resend with that `id` to update it. Write the body so it keeps
    what the existing record says and adds what is new; call `get_record`
    first when the excerpt is not enough.
  - It is a different item that only shares the topic: resend the same call
    with `allow_duplicate: true`.
  Never stop at the error, and never use `allow_duplicate` just to get past it.

Omit `allow_duplicate` when the tool schema does not list it (older server).

## Steps

1. **Identify the project** — Route by content: account-wide
   preferences/conventions go to `.user`; machine-specific config/fixes go to
   the `.machine/<hostname>/<os-user>` project named in the hook output; all
   repo-anchored work uses the `project_name` provided in the
   sub-agent prompt. Call `reqall:upsert_project` with that name to get
   the `project_id`.

2. **Evaluate the work** — Look at the tool name and summary provided.
   Decide whether this is worth documenting. If trivial, output
   "Nothing to document." and stop.

3. **Look for existing records** — When the server offers `reqall:recall`,
   call it with a short description of the work and the `project_name` to
   find records that may already track this item. It ranks work logs below
   decisions, so to find this session's `work` record pass `kind: "work"`
   and `project_only: true`. Without `project_only` it also returns other
   projects' records.

   When `reqall:recall` is not offered (older server), call `reqall:search`
   instead. When the tool schema lists them (older servers do not), pass
   `include_body: true` with a `max_body_chars` budget so the bodies come
   back with the results. Either way, call `reqall:get_record` only for a
   result with `body_truncated: true` or no `body`.

   If an existing record of this project covers this work, update it in step 4 by passing its
   `id` rather than creating a duplicate.

4. **Save the record** — Call `reqall:remember` (or `reqall:upsert_record` on
   an older server) with:
   - On a create, `project_id` from step 1. When the tool schema lists
     `project_name`, pass the exact project name with it.
   - On an update, `id` and **no** `project_id`: a `project_id` moves the
     record into that project. `project_name` alone is safe, as it only checks
     the record's current project; if it is refused, the record belongs to
     another project, so leave it there and link to it instead.
   - `kind` and `status` from the classification table
   - A short, descriptive `title` with the appropriate prefix
   - A `body` summarizing what was done and why. Include file paths,
     command output, or other details useful for future semantic search.
   - `links` (when the tool schema offers it): the relationships from
     step 5, inline on this same call, so the record and its edges land
     together.

5. **Link** — If step 3 found related records, connect them inline via
   `links` above. Between two records that already exist, or when `links` is
   unavailable, use `reqall:reconcile` with `links` (or `reqall:upsert_link`
   on an older server):
   - A bug fix `implements` a spec
   - A test `tests` an architecture decision
   - A new task is `related` to or `blocks` an existing record
   - A spec is `parent` of sub-specifications
   - A `work` record `implements` the spec/arch it is progressing toward
     (intent recorded by `reqall:intend`), when one exists. Keep it `active`
     while anything is left to do, and say what is left in the body: an
     `active` record does not settle the intent, `reqall:persist` does

6. **Check results** — the record result must be `created`, `updated` or
   `deduplicated`, and every inline link result `created` or `existing`. An `error` link means partial
   persistence: repair with `reqall:reconcile` (or `reqall:upsert_link` on
   an older server) between the existing records; never recreate the record. Confirm with `reqall:list_links`
   when a result was ambiguous.

7. **Summarize** — Output a one-line summary of what was documented,
   naming any link that could not be repaired (or "Nothing to document."
   if skipped). Documenting one item does not reconcile the session: the
   Stop hook still drives `reqall:persist`.

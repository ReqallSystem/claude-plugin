---
name: intend
description: Record agreed intent (a spec or arch record) and its links in Reqall before starting work
when_to_use: After the user has agreed to an approach — a plan was accepted, or a specific change was requested — and before the first edit. Triggered by the ExitPlanMode and UserPromptSubmit hooks.
allowed-tools:
  - mcp__plugin_reqall_reqall__upsert_project
  - mcp__plugin_reqall_reqall__recall
  - mcp__plugin_reqall_reqall__search
  - mcp__plugin_reqall_reqall__get_record
  - mcp__plugin_reqall_reqall__list_records
  - mcp__plugin_reqall_reqall__implications
  - mcp__plugin_reqall_reqall__impact
  - mcp__plugin_reqall_reqall__remember
  - mcp__plugin_reqall_reqall__upsert_record
  - mcp__plugin_reqall_reqall__reconcile
  - mcp__plugin_reqall_reqall__upsert_link
  - mcp__plugin_reqall_reqall__list_links
  - mcp__Reqall__upsert_project
  - mcp__Reqall__recall
  - mcp__Reqall__search
  - mcp__Reqall__get_record
  - mcp__Reqall__list_records
  - mcp__Reqall__implications
  - mcp__Reqall__impact
  - mcp__Reqall__remember
  - mcp__Reqall__upsert_record
  - mcp__Reqall__reconcile
  - mcp__Reqall__upsert_link
  - mcp__Reqall__list_links
---

# Record Intent

Write down *what is to be* before doing it. A spec (new behavior) or arch
(structural decision) record created here is the yardstick the `persist`
skill later measures the session's work against: fulfilled intent gets a
`work --implements--> spec` link; unfulfilled intent gets a blocking todo.

This is deliberately small: at most two write calls, usually one.

## When to Run

Run only when **both** hold:

1. The work introduces new behavior, a contract, or a structural decision —
   not a chore, a typo, a single-file fix, a question, or chat.
2. The scope is agreed — a plan was accepted (ExitPlanMode), or the user
   confirmed an approach or asked for a specific change.

If either fails, do nothing and say nothing. Over-recording intent creates
spec inflation, which is worse than a missing record.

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

1. **Identify the project** — Use the Project identity policy above, preserving
   an explicit operation argument or authoritative hook binding. Call
   `reqall:upsert_project` with that exact name to get the `project_id`.

2. **Look for existing intent first** — When the server offers
   `reqall:recall`, call it with a one-sentence description of the intended
   change, `project_name` set, and `kind: "spec"` or `"arch"` as appropriate
   (or omit kind). It returns the best matches with their bodies and links,
   and nothing when nothing is relevant.

   When `reqall:recall` is not offered (older server), call `reqall:search`
   with the same arguments. When the tool schema lists them (older servers do
   not), pass `include_body: true` with a `max_body_chars` budget so the
   bodies come back with the results.

   Call `reqall:get_record` on the best hit if it is still ambiguous: its
   result has `body_truncated: true` or no `body`.

3. **Prefer existing over new**
   - An existing spec/arch already describes this intent → call
     `reqall:get_record` on it (required, even if step 2 already showed
     enough: the read registers the record with the intent tracker, so the
     Stop/PreCompact hooks can still name it after compaction). Then
     **update it** via `reqall:remember` (or `reqall:upsert_record` on an
     older server; pass its `id`) only if the agreed scope adds something;
     otherwise leave it as is. On an update send **no** `project_id`: it
     would move the record into that project. `project_name` alone is safe, as
     it only checks the record's current project. Do not update a match from
     another project: link to it.
   - No match → **create one record** with `reqall:remember` (or
     `reqall:upsert_record` on an older server) and the `project_id` from
     step 1.
     When the tool schema lists `project_name`, pass the exact project name
     with it.
     - `kind: "spec"`, `status: "open"` for new or changed behavior.
       Title prefix by area: `SPEC:`, `API:`, `AUTH:`, `DATA:`, `UI:`.
     - `kind: "arch"`, `status: "open"` for a structural decision the work
       will realize. Title prefix `ARCH:`.
     - `body`: what will exist when the work is done, why, the agreed
       approach (the accepted plan summary if there is one), acceptance
       criteria, and explicit non-goals. Write for future semantic search,
       not for this session. Reference the GH issue or ticket if any.
     - `links`: pass the relationships from step 4 **inline on this same
       call** when the tool schema offers `links` — one call creates the
       record and its edges. `reqall:remember` also accepts the inverse
       labels `implemented_by`, `tested_by`, `blocked_by`, `contains` and
       `part_of`, read from the new record's side; `reqall:upsert_record`
       takes only `implements`, `tests`, `blocks`, `parent` and `related`.
       To link two records that already exist, use `reqall:reconcile` with
       `links` (or `reqall:upsert_link` on an older server).

4. **Link** — For each related record found in step 2:
   - new spec is a `parent` of, or `related` to, an existing broader spec
   - new spec `implements` an existing arch decision
   - existing open issue/todo is `related` to the intent it motivated
   - if the task changes tracked behavior, call `reqall:implications` on the
     existing record: `affected` is what implements it, tests it, is blocked
     by it or is contained in it, and `governed_by` is what constrains it.
     On an older server call `reqall:impact` instead (with
     `direction: "semantic"` when the tool schema lists it, since the
     default follows outgoing links only). Link anything downstream that
     this work touches as `related`

5. **Check the link results** — every inline link reports `created`,
   `existing`, or `error`. An `error` is partial persistence: repair it
   with `reqall:reconcile` (or `reqall:upsert_link` on an older server)
   between the two existing records; do not
   save the spec again without its `id`, and never create it twice. Confirm
   with `reqall:list_links` when the result was ambiguous.

6. **Report in one line** — "Intent: #<id> <kind> <title> (created|updated|
   existing), linked to #a, #b." Then start the work.

The PostToolUse hook records the ids of spec/arch records written or read
here, so the Stop and PreCompact hooks can hand them to `persist` for
reconciliation. Nothing further is required from this skill.

## Do Not

- Make a separate call for a link you could have passed inline on the
  `remember` / `upsert_record` call — the second call is the one that
  gets skipped, and an unlinked spec is invisible to
  `implications`.
- Create a record for work that has no agreed scope yet — ask, or wait for
  the plan to be accepted.
- Create more than one spec/arch per task. Sub-scopes belong in the body.
- Create `work`, `todo`, or `issue` records here — those are outcomes,
  which `persist` and `document` handle.
- Duplicate an existing spec because its wording differs. Update or link.

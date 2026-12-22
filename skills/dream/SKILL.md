---
name: dream
description: Review a diverse sample of project memory and save practical improvements, counterfactuals, and speculative leaps as dream records
disable-model-invocation: true
argument-hint: "[seed prompt]"
allowed-tools:
  - mcp__plugin_reqall_reqall__dream_sample
  - mcp__plugin_reqall_reqall__get_record
  - mcp__plugin_reqall_reqall__list_links
  - mcp__plugin_reqall_reqall__remember
  - mcp__plugin_reqall_reqall__upsert_record
  - mcp__plugin_reqall_reqall__upsert_link
  - mcp__Reqall__dream_sample
  - mcp__Reqall__get_record
  - mcp__Reqall__list_links
  - mcp__Reqall__remember
  - mcp__Reqall__upsert_record
  - mcp__Reqall__upsert_link
---

# Dream — Generative Memory Review

Review a diverse cross-section of this project's memory and generate 3–6
proposals spanning practical improvements, counterfactual end-states, and wild,
almost-hallucinatory leaps. Dreams are saved as `dream` records (excluded from
normal search, recall, and listing by default) and later reviewed in SLEEP.

## Session attribution

The SessionStart hook message carries a write-attribution label of the form
`session_id="claude:<session id>"`. Pass it as the `session_id` argument on
every Reqall write tool call whose schema lists that argument —
`remember`, `upsert_record`, `upsert_link`; inline `links` ride along with the
record write that carries them. Omit it when the tool schema has no `session_id` argument
(older server); never send unsupported fields. It is correlation metadata only:
it grants nothing, proves nothing, and is not the subscription `subscriber`
label.

## Project identity

Preserve explicit operation arguments (including a DREAM target). Otherwise the
hook-provided `project_name` or delegated binding is authoritative: reuse its exact
identity through sampling, saving, and verification; do not re-derive it.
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

## Automatic redaction

The server replaces values that look like secrets or personal data (API keys,
tokens, private keys, connection strings, card and government id numbers,
email addresses, phone numbers, IP addresses) with a placeholder such as
`[redacted:github_token]` before it saves a record. Any other long
random-looking string (a base64 blob, a generated id or token) becomes
`[redacted:high_entropy]`; file paths are left alone. A placeholder in a saved
record is expected: do not resend or reword the record to get the value stored.

## Steps

1. **Sample the project** — Resolve the exact `project_name` using the Project
   identity policy above. Call `reqall:dream_sample` with `project_name`, plus
   `prompt` if the user supplied a seed topic or question, and
   `include_other_projects: true` **only** if the user explicitly asked for
   cross-project wildcards (default is `false`, and the server skips it on
   shared or public targets). Do **not** call `upsert_project` first —
   `dream_sample` resolves without creating a project. If `reqall:dream_sample`
   is not offered, the server is older: say so and stop. Do not rebuild a
   sample from `list_records`.

2. **Check minimum memory** — If `stats.project_record_count < 3`, say there
   isn't enough project memory to dream on yet and stop.

3. **Inspect the sample and verify truncated sources** — Read every sampled
   record, its `sample_reason`, its 1-hop `links`, and `existing_dreams`. Avoid
   repeating anything already in `existing_dreams` or tracked as a linked
   `todo` or `issue`. **Before claiming a contradiction, proposing an edit, or
   citing details from a shortened excerpt on any record with
   `body_truncated: true`, call `reqall:get_record` on it first.**

4. **Generate 3–6 dreams across two tiers**:
   - **Practical (`DREAM:` prefix, 2–4 records):**
     - Stale or contradicting memory: a live `arch` or `spec` conflicting with
       an open `issue` or newer `proc`, with a concrete proposed update.
     - Counterfactual end-state: simulate *"what does the system look or behave
       like once this `todo` or `issue` is resolved?"* and name the follow-on
       simplification or capability.
     - Missing synthesis: an `orphan` + `hub`, or `proc` + `spec`, that imply a
       cleaner abstraction or missing invariant.
   - **Speculative / liminal (`WILD:` prefix, 1–2 records):**
     - Assumption inversion: invert a core assumption in a sampled `arch`/`spec`.
     - Unexpected collision: fuse two unrelated sampled records (or a
       `cross_project` wildcard) into a novel feature or architecture jump.
     - Constraint removal: imagine the biggest recurring bottleneck in the
       sample vanished — what would you build instead?
     - Even wild dreams must cite the exact sampled record IDs that sparked
       them and state *what would have to be true* for the idea to work.

5. **Save or display** — Check `project.can_write`:
   - If `project.can_write` is `true`: auto-save each dream via
     `reqall:remember` (or `reqall:upsert_record` on an older server) with `project_id: project.id` (when the tool schema
     lists `project_name`, pass the exact project name with it; on updates
     `project_name` only checks the record's current project), `kind: "dream"`,
     `status: "open"`, `title` (`DREAM: ...` or `WILD: ...`), a concise
     structured `body` (`Sparked by`, `Proposal`, `Why it matters`, and for
     `WILD:` `What would have to be true`), inline `links` using
     `relationship: "related"` to each inspiring record with `linkable: true`
     (cite any non-linkable inspirations in the body text instead), and
     `session_id` when the schema lists it.
   - **Duplicate handling for dreams:** if the save returns
     `action: "deduplicated"`, treat it as already saved. If it fails with code
     `duplicate_candidate`, **skip saving that dream** (do **not** pass
     `allow_duplicate: true` and do not overwrite the existing dream) and note
     which existing record it matched.
   - **Check inline link results:** every inline link reports `created`,
     `existing`, or `error`. Repair an `error` with `reqall:upsert_link` (never
     by creating the record again) and report any unresolved error.
   - If `project.can_write` is `false`: present the dreams directly in your
     reply without saving them and note that the project is
     read-only (or writes are disabled).

6. **Report** — Summarize sampled counts (by `sample_reason`, seed prompt if
   used, and whether cross-project wildcards were skipped), list every saved
   (or displayed) dream with its ID, tier, title, and inspiring source IDs, and
   note any skipped duplicates or link errors.

## Guardrails

- **Never mutate non-`dream` records during `dream`.** Propose updates as
  `dream` records linked `related` to the target.
- **Only use `related` links** from a `dream` (the server rejects `implements`,
  `tests`, `blocks`, and `parent` on dreams).
- **Never pull private material into a shared or public project.** Cross-project
  wildcards are off by default and never used on shared/public targets.
- **No fabricated record IDs.** Cite only IDs returned by `dream_sample` or
  verified via `get_record`.

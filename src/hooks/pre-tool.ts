#!/usr/bin/env node
/**
 * PreToolUse (Write|Edit|NotebookEdit): surface file-specific records before
 * modification.
 *
 * Asks for search even when the server offers recall: a file path can be a
 * weak match by meaning, and recall leaves weak matches out.
 *
 * Asked once per file and agent within REQALL_FILE_INTERVAL_MIN (default 30,
 * 0 asks on every edit), so a run of edits to one file is not interrupted by
 * the same question. A subagent has its own context and is asked separately.
 */
import { createHash } from 'node:crypto';
import { emitContext, intervalEnv, projectName, readStdin, sessionKey, throttle } from './common.js';

const input = readStdin();
const toolInput = input.tool_input ?? {};
const filePath =
  (toolInput.file_path as string | undefined) ||
  (toolInput.notebook_path as string | undefined);

const fileKey = (): string =>
  createHash('sha256').update(`${input.agent_id ?? ''}\0${filePath}`).digest('hex').slice(0, 16);

if (filePath && throttle(`file-${fileKey()}-${sessionKey(input)}`, intervalEnv('REQALL_FILE_INTERVAL_MIN', 30))) {
  const name = projectName(input);
  emitContext(
    'PreToolUse',
    `[reqall] Before modifying ${filePath}, call reqall:search with query="${filePath}" ` +
      `and project_name="${name}" to check for relevant records (specs, open issues, ` +
      `architecture decisions). When the search schema lists them, also pass include_body=true ` +
      `and max_body_chars=2000, and call get_record only for a result with body_truncated=true ` +
      `or no body. If results are found, consider them before proceeding; if the ` +
      `edit changes what one of them describes, call implications on it first (impact on an ` +
      `older server, with direction="semantic" where its schema lists it).`,
  );
}

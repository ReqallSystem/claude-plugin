#!/usr/bin/env node
/** PreToolUse (Write|Edit|NotebookEdit): surface file-specific records before modification. */
import { emitContext, projectName, readStdin } from './common.js';

const input = readStdin();
const toolInput = input.tool_input ?? {};
const filePath =
  (toolInput.file_path as string | undefined) ||
  (toolInput.notebook_path as string | undefined);

if (filePath) {
  const name = projectName(input);
  emitContext(
    'PreToolUse',
    `[reqall] Before modifying ${filePath}, call reqall:search with query="${filePath}" ` +
      `and project_name="${name}" to check for relevant records (specs, open issues, ` +
      `architecture decisions). When the search schema lists them, also pass include_body=true ` +
      `and max_body_chars=2000, and call get_record only for a result with body_truncated=true ` +
      `or no body. If results are found, consider them before proceeding.`,
  );
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, mkdirSync, writeFileSync, readFileSync, utimesSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function runHook(name, input, env = {}) {
  const result = spawnSync(
    process.execPath,
    [join(root, 'dist', 'src', 'hooks', `${name}.js`)],
    {
      input: JSON.stringify(input),
      encoding: 'utf-8',
      env: { ...process.env, REQALL_PROJECT_NAME: 'TestProj', REQALL_API_KEY: '', ...env },
    },
  );
  assert.equal(result.status, 0, `hook ${name} exited ${result.status}: ${result.stderr}`);
  const out = result.stdout.trim();
  return out ? JSON.parse(out) : null;
}


/** Async variant for tests that run an in-process mock server: spawnSync would block it. */
function runHookAsync(name, input, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'dist', 'src', 'hooks', `${name}.js`)], {
      env: { ...process.env, REQALL_PROJECT_NAME: 'TestProj', REQALL_API_KEY: '', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`hook ${name} exited ${code}: ${stderr}`));
      const out = stdout.trim();
      resolve(out ? JSON.parse(out) : null);
    });
    child.stdin.end(JSON.stringify(input));
  });
}

function dataDir() {
  return mkdtempSync(join(tmpdir(), 'reqall-hook-test-'));
}

test('portable naming: shipped session-start discovers ancestor YAML before package metadata', () => {
  const dir = dataDir();
  const cwd = join(dir, 'src');
  mkdirSync(cwd);
  writeFileSync(join(dir, '.reqall.yaml'), 'project: acme/portable\n');
  writeFileSync(join(cwd, 'package.json'), '{"name":"@acme/package"}');
  const env = { CLAUDE_PLUGIN_DATA: dataDir(), REQALL_PROJECT_NAME: '', REQALL_API_KEY: '', REQALL_WORKSPACE_ROOT: dir };
  const out = runHook('session-start', { session_id: 'portable', cwd }, env);
  assert.match(out.hookSpecificOutput.additionalContext, /project_name=acme\/portable:/);
});

test('portable naming: selection survives subsequent hooks and synthetic reports', () => {
  const cwd = dataDir();
  writeFileSync(join(cwd, 'package.json'), '{"name":"@acme/local"}');
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PROJECT_NAME: '', REQALL_API_KEY: '', REQALL_WORKSPACE_ROOT: cwd, REQALL_INTENT_INTERVAL_MIN: '0' };
  const input = { session_id: 'retained', cwd };
  runHook('user-prompt-submit', { ...input, prompt: 'project: "acme/chosen" implement the requested feature' }, env);
  runHook('user-prompt-submit', { ...input, prompt: 'continue' }, env);
  for (const hook of ['session-start', 'pre-compact', 'plan-accepted']) {
    const out = runHook(hook, { ...input, tool_name: 'ExitPlanMode' }, env);
    assert.match(out.hookSpecificOutput.additionalContext, /acme\/chosen/, hook);
  }
  runHook('user-prompt-submit', { ...input, prompt: '[ASYNC SUBAGENT REPORT] example project_name=wrong/example; tests complete' }, env);
  assert.equal(JSON.parse(readFileSync(join(data, 'state-retained'), 'utf8')).prompt_project, 'acme/chosen');
});

test('portable naming: package, workspace boundary, and local origin fallthrough reach shipped hooks', () => {
  const dir = dataDir();
  const workspace = join(dir, 'workspace');
  const cwd = join(workspace, 'src', 'work');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(dir, '.reqall.yml'), 'project: outside/boundary\n');
  const env = { CLAUDE_PLUGIN_DATA: dataDir(), REQALL_PROJECT_NAME: '  ', REQALL_API_KEY: '', REQALL_WORKSPACE_ROOT: workspace };
  const context = () => runHook('session-start', { session_id: 'boundaries', cwd }, env).hookSpecificOutput.additionalContext;
  assert.match(context(), /project_name=src\/work:/);
  writeFileSync(join(cwd, 'package.json'), '{"name":"@acme/package"}');
  assert.match(context(), /project_name=acme\/package:/);
  assert.equal(spawnSync('git', ['init', '-q', cwd]).status, 0);
  assert.equal(spawnSync('git', ['-C', cwd, 'remote', 'add', 'origin', '/local/not-portable.git']).status, 0);
  assert.match(context(), /project_name=acme\/package:/);
  assert.equal(spawnSync('git', ['-C', cwd, 'remote', 'set-url', 'origin', 'https://gitlab.com/group/sub/repo.git/']).status, 0);
  assert.match(context(), /project_name=sub\/repo:/);
  env.REQALL_PROJECT_NAME = '  historical Explicit Name  ';
  assert.match(context(), /project_name=historical Explicit Name:/);
});

test('portable naming: remote-derived names must satisfy the automatic-name grammar', () => {
  const dir = dataDir();
  const cwd = join(dir, 'app');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'package.json'), '{"name":"@acme/fallback"}');
  const env = { CLAUDE_PLUGIN_DATA: dataDir(), REQALL_PROJECT_NAME: '', REQALL_API_KEY: '', REQALL_WORKSPACE_ROOT: dir };
  const context = () => runHook('session-start', { session_id: 'grammar', cwd }, env).hookSpecificOutput.additionalContext;
  assert.equal(spawnSync('git', ['init', '-q', cwd]).status, 0);
  for (const origin of ['https://host/org/r%C3%A9po.git', 'git@host:org/my repo.git', 'https://host/org/rép.git', 'ssh://git@host/org/re$po.git']) {
    assert.equal(spawnSync('git', ['-C', cwd, 'remote', origin.startsWith('https://host/org/r%') ? 'add' : 'set-url', 'origin', origin]).status, 0, origin);
    assert.match(context(), /project_name=acme\/fallback:/, origin);
  }
  assert.equal(spawnSync('git', ['-C', cwd, 'remote', 'set-url', 'origin', 'git@host:org/valid_repo.v2.git']).status, 0);
  assert.match(context(), /project_name=org\/valid_repo\.v2:/);
});

test('portable naming: YAML project takes precedence over its name alias', () => {
  const dir = dataDir();
  const cwd = join(dir, 'app');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'package.json'), '{"name":"@acme/fallback"}');
  const env = { CLAUDE_PLUGIN_DATA: dataDir(), REQALL_PROJECT_NAME: '', REQALL_API_KEY: '', REQALL_WORKSPACE_ROOT: dir };
  const context = () => runHook('session-start', { session_id: 'aliases', cwd }, env).hookSpecificOutput.additionalContext;
  // PROJECT_NAMING contract (fixture yaml-project-priority): a valid `project` wins.
  writeFileSync(join(cwd, '.reqall.yml'), 'project: acme/one\nname: acme/two\n');
  assert.match(context(), /project_name=acme\/one:/);
  writeFileSync(join(cwd, '.reqall.yml'), 'project: acme/one\nproject: acme/two\n');
  assert.match(context(), /project_name=acme\/fallback:/);
  writeFileSync(join(cwd, '.reqall.yml'), 'project: acme/same\nname: "acme/same"\n');
  assert.match(context(), /project_name=acme\/same:/);
  writeFileSync(join(cwd, '.reqall.yml'), 'name: acme/alias-only\n');
  assert.match(context(), /project_name=acme\/alias-only:/);
});

test('portable naming: rebinding invalidates cached project id but retains old cursor for release', () => {
  const cwd = dataDir();
  const data = dataDir();
  writeFileSync(join(data, 'state-rebind'), JSON.stringify({ project_id: 17, project_name: 'old/name', subscribed_project_id: 17, subscribed_project_name: 'old/name' }));
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PROJECT_NAME: '', REQALL_API_KEY: '', REQALL_WORKSPACE_ROOT: cwd };
  const out = runHook('user-prompt-submit', { cwd, session_id: 'rebind', prompt: 'project_name=new/name' }, env);
  const st = JSON.parse(readFileSync(join(data, 'state-rebind'), 'utf8'));
  assert.equal(st.project_id, undefined);
  assert.equal(st.project_name, 'new/name');
  assert.equal(st.subscribed_project_id, 17);
  assert.match(out.hookSpecificOutput.additionalContext, /unsubscribe_project/);
});

test('session-start emits additionalContext with project name and context skill', () => {
  const out = runHook('session-start', {
    hook_event_name: 'SessionStart',
    session_id: 'abc',
    cwd: root,
  });
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /\[reqall\]/);
  assert.match(ctx, /TestProj/);
  assert.match(ctx, /reqall:context/);
});

test('pre-tool emits per-file search context from tool_input.file_path', () => {
  const out = runHook('pre-tool', {
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: 'C:/x/y.ts' },
  }, { CLAUDE_PLUGIN_DATA: dataDir() });
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /C:\/x\/y\.ts/);
  assert.match(ctx, /search/);
  assert.match(ctx, /TestProj/);
  assert.match(ctx, /When the search schema lists them, also pass include_body=true and max_body_chars=2000/);
  assert.match(ctx, /get_record only for a result with body_truncated=true or no body/);
});

test('pre-tool uses notebook_path when file_path absent', () => {
  const out = runHook('pre-tool', {
    tool_name: 'NotebookEdit',
    tool_input: { notebook_path: '/n/b.ipynb' },
  }, { CLAUDE_PLUGIN_DATA: dataDir() });
  assert.match(out.hookSpecificOutput.additionalContext, /\/n\/b\.ipynb/);
});

test('pre-tool stays on search, points at implications, and asks once per file, agent and session', () => {
  const env = { CLAUDE_PLUGIN_DATA: dataDir() };
  const ask = (file, extra = {}, e = env) =>
    runHook('pre-tool', { session_id: 'f1', tool_name: 'Edit', tool_input: { file_path: file }, ...extra }, e);
  const ctx = ask('/a.ts').hookSpecificOutput.additionalContext;
  assert.match(ctx, /call reqall:search with query="\/a\.ts"/, 'recall can leave a file path out as a weak match');
  assert.doesNotMatch(ctx, /recall/);
  assert.match(ctx, /call implications on it first \(impact on an older server, with direction="semantic" where its schema lists it\)/);
  assert.equal(ask('/a.ts'), null, 'a second edit of the same file is not interrupted');
  assert.ok(ask('/b.ts'), 'another file is asked about');
  assert.ok(ask('/a.ts', { agent_id: 'sub-1' }), 'a subagent has not seen the first answer');
  assert.ok(ask('/a.ts', { session_id: 'f2' }), 'nor has another session');
  assert.ok(ask('/a.ts', {}, { ...env, REQALL_FILE_INTERVAL_MIN: '0' }), '0 asks on every edit');
  runHook('session-end', { session_id: 'f1' }, env);
  assert.deepEqual(readdirSync(env.CLAUDE_PLUGIN_DATA).filter((f) => f.endsWith('-f1')), [], 'cleaned up with the session');
});

test('pre-tool is silent when no path in tool_input', () => {
  const out = runHook('pre-tool', { tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.equal(out, null);
});

test('post-tool emits documentation context, then throttles within interval', () => {
  const data = dataDir();
  const input = {
    hook_event_name: 'PostToolUse',
    session_id: 's1',
    tool_name: 'Write',
    tool_input: { file_path: '/a.ts' },
  };
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_DOC_INTERVAL_MIN: '10' };
  const first = runHook('post-tool', input, env);
  assert.equal(first.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(first.hookSpecificOutput.additionalContext, /reqall:document|document/i);
  const second = runHook('post-tool', input, env);
  assert.equal(second, null, 'second emission within interval should be throttled');
});

test('post-tool interval of 0 disables throttling', () => {
  const data = dataDir();
  const input = { tool_name: 'Edit', tool_input: { file_path: '/b.ts' }, session_id: 's1' };
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_DOC_INTERVAL_MIN: '0' };
  assert.notEqual(runHook('post-tool', input, env), null);
  assert.notEqual(runHook('post-tool', input, env), null);
});

test('stop blocks active sessions and clears the activity marker only after verification', () => {
  const data = dataDir();
  const env = {
    CLAUDE_PLUGIN_DATA: data,
    REQALL_DOC_INTERVAL_MIN: '0',
    REQALL_PERSIST_INTERVAL_MIN: '0',
    REQALL_IDLE_PERSIST_INTERVAL_MIN: '0',
  };
  runHook('post-tool', { session_id: 's2', tool_name: 'Write', tool_input: { file_path: '/a.ts' } }, env);
  const out = runHook('stop', { session_id: 's2', stop_hook_active: false }, env);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /reqall:persist/);
  assert.match(out.reason, /TestProj/);
  const still = runHook('stop', { session_id: 's2', stop_hook_active: false }, env);
  assert.equal(still.decision, 'block', 'a block is a request, not proof persist ran: marker survives');
  const verify = runHook('stop', { session_id: 's2', stop_hook_active: true }, env);
  assert.equal(verify, null, 'no intent owed: verification pass lets the turn end');
  const again = runHook('stop', { session_id: 's2', stop_hook_active: false }, env);
  assert.equal(again, null, 'marker cleared by the verification pass; idle blocks disabled');
});

test('stop blocks idle sessions at the idle interval when one is set', () => {
  const data = dataDir();
  const out = runHook(
    'stop',
    { hook_event_name: 'Stop', session_id: 's3', stop_hook_active: false },
    { CLAUDE_PLUGIN_DATA: data, REQALL_IDLE_PERSIST_INTERVAL_MIN: '120' },
  );
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /reqall:persist/);
});

test('stop is silent for idle sessions by default and when idle interval is 0', () => {
  const byDefault = runHook('stop', { session_id: 's4', stop_hook_active: false }, { CLAUDE_PLUGIN_DATA: dataDir() });
  assert.equal(byDefault, null, 'a chat-only session owes nothing the hook can see');
  const out = runHook(
    'stop',
    { session_id: 's4', stop_hook_active: false },
    { CLAUDE_PLUGIN_DATA: dataDir(), REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' },
  );
  assert.equal(out, null);
});

test('stop is silent when stop_hook_active is true', () => {
  const data = dataDir();
  const out = runHook(
    'stop',
    { session_id: 's5', stop_hook_active: true },
    { CLAUDE_PLUGIN_DATA: data },
  );
  assert.equal(out, null);
});

test('stop throttles repeat blocks within persist interval for same session', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PERSIST_INTERVAL_MIN: '30', REQALL_DOC_INTERVAL_MIN: '0' };
  const input = { session_id: 's6', stop_hook_active: false };
  runHook('post-tool', { session_id: 's6', tool_name: 'Write', tool_input: { file_path: '/a.ts' } }, env);
  assert.equal(runHook('stop', input, env).decision, 'block');
  assert.equal(runHook('stop', input, env), null, 'second block within interval should be suppressed');
});

test('subagent-stop is silent but records activity for the stop hook', () => {
  const data = dataDir();
  const env = {
    CLAUDE_PLUGIN_DATA: data,
    REQALL_PERSIST_INTERVAL_MIN: '0',
    REQALL_IDLE_PERSIST_INTERVAL_MIN: '0',
  };
  const out = runHook('subagent-stop', { agent_type: 'Plan', session_id: 's7' }, env);
  assert.equal(out, null, 'SubagentStop output is ignored by Claude Code, so emit nothing');
  const stop = runHook('stop', { session_id: 's7', stop_hook_active: false }, env);
  assert.equal(stop.decision, 'block', 'subagent activity should enable the active persist path');
});

test('user-prompt-submit nudges intend for task-shaped prompts, then throttles', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_INTENT_INTERVAL_MIN: '15' };
  const input = {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'u1',
    prompt: 'Please add rate limiting to the upload endpoint and cover it with tests',
  };
  const first = runHook('user-prompt-submit', input, env);
  assert.equal(first.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(first.hookSpecificOutput.additionalContext, /reqall:intend/);
  assert.match(first.hookSpecificOutput.additionalContext, /TestProj/);
  assert.equal(runHook('user-prompt-submit', input, env), null, 'throttled within interval');
});

test('user-prompt-submit skips short prompts and slash commands', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_INTENT_INTERVAL_MIN: '0' };
  assert.equal(runHook('user-prompt-submit', { session_id: 'u2', prompt: 'yes, go ahead' }, env), null);
  assert.equal(
    runHook('user-prompt-submit', { session_id: 'u2', prompt: '/reqall:review issues please and thank you' }, env),
    null,
  );
  assert.equal(runHook('user-prompt-submit', { session_id: 'u2' }, env), null);
});

test('plan-accepted instructs intend after ExitPlanMode and marks activity', () => {
  const data = dataDir();
  const env = {
    CLAUDE_PLUGIN_DATA: data,
    REQALL_PERSIST_INTERVAL_MIN: '0',
    REQALL_IDLE_PERSIST_INTERVAL_MIN: '0',
  };
  const out = runHook(
    'plan-accepted',
    { hook_event_name: 'PostToolUse', session_id: 'p1', tool_name: 'ExitPlanMode', tool_input: {} },
    env,
  );
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(out.hookSpecificOutput.additionalContext, /reqall:intend/);
  assert.match(out.hookSpecificOutput.additionalContext, /plan/i);
  const stop = runHook('stop', { session_id: 'p1', stop_hook_active: false }, env);
  assert.equal(stop.decision, 'block', 'plan acceptance counts as session activity');
});

test('plan-accepted is silent for other tools', () => {
  assert.equal(runHook('plan-accepted', { tool_name: 'Write', tool_input: { file_path: '/a' } }), null);
});

const specResponse = JSON.stringify({
  ok: true,
  data: {
    action: 'created',
    record: { id: 4695, project_id: 1, kind: 'spec', title: 'SPEC: Intent flow', status: 'open' },
  },
});

test('intent-track records spec upserts (content-block response) and stop lists them for reconciliation', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  const out = runHook(
    'reqall-track',
    {
      hook_event_name: 'PostToolUse',
      session_id: 'i1',
      tool_name: 'mcp__plugin_reqall_reqall__upsert_record',
      tool_input: { project_id: 1, kind: 'spec', title: 'SPEC: Intent flow', body: '...' },
      tool_response: [{ type: 'text', text: specResponse }],
    },
    env,
  );
  assert.equal(out, null, 'intent-track is side-effect only');
  const stop = runHook('stop', { session_id: 'i1', stop_hook_active: false }, env);
  assert.equal(stop.decision, 'block', 'intent alone is persistable work');
  assert.match(stop.reason, /Intent records written this session: #4695 spec "SPEC: Intent flow"/);
  // Links ride inline on upsert_record; the prompt must never ask for the second call.
  assert.match(stop.reason, /links: \[\{target_id: <intent id>, relationship: "implements"\}\]/);
  assert.match(stop.reason, /links: \[\{target_id: <intent id>, relationship: "blocks"\}\]/);
  assert.doesNotMatch(stop.reason, /upsert_link (work|todo)/);
  // Persist wrote a work record linking the spec inline: the verification pass clears it.
  runHook(
    'reqall-track',
    {
      session_id: 'i1',
      tool_name: 'mcp__plugin_reqall_reqall__upsert_record',
      tool_input: { kind: 'work', title: 'WORK: x', links: [{ target_id: 4695, relationship: 'implements' }] },
      tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data: { action: 'created', record: { id: 9001, kind: 'work', title: 'WORK: x' }, links: [{ target_id: 4695, target_table: 'records', relationship: 'implements', direction: 'outgoing', action: 'created' }] } }) }],
    },
    env,
  );
  assert.equal(runHook('stop', { session_id: 'i1', stop_hook_active: true }, env), null, 'covered intent: no re-block');
  const pc = runHook('pre-compact', { session_id: 'i1' }, env);
  assert.doesNotMatch(pc.hookSpecificOutput.additionalContext, /#4695/);
});

test('stop re-blocks once when persist ran without linking the intent, then keeps it on file', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  runHook(
    'reqall-track',
    { session_id: 'v1', tool_name: 'mcp__plugin_reqall_reqall__upsert_record', tool_input: { kind: 'spec', title: 'SPEC: Intent flow' }, tool_response: [{ type: 'text', text: specResponse }] },
    env,
  );
  assert.equal(runHook('stop', { session_id: 'v1', stop_hook_active: false }, env).decision, 'block');
  // persist wrote an outcome but forgot the link
  runHook(
    'reqall-track',
    { session_id: 'v1', tool_name: 'mcp__plugin_reqall_reqall__upsert_record', tool_input: { kind: 'work', title: 'WORK: x' }, tool_response: { ok: true, data: { action: 'created', record: { id: 9002, kind: 'work', title: 'WORK: x' } } } },
    env,
  );
  const re = runHook('stop', { session_id: 'v1', stop_hook_active: true }, env);
  assert.equal(re.decision, 'block', 'uncovered written intent re-blocks once');
  assert.match(re.reason, /no outcome record links to #4695 spec "SPEC: Intent flow"/);
  assert.match(re.reason, /Link the existing work\/todo record to it: reconcile with links: .*on an older server upsert_record/);
  const through = runHook('stop', { session_id: 'v1', stop_hook_active: true }, env);
  assert.equal(through, null, 'never re-blocks twice in one cycle');
  const next = runHook('stop', { session_id: 'v1', stop_hook_active: false }, env);
  assert.equal(next.decision, 'block', 'the owed intent is still persistable work at the next Stop');
  assert.match(next.reason, /Intent records written this session: #4695/);
});

test('stop verification pass ignores blocks it did not issue and clears via blocks links too', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  runHook(
    'reqall-track',
    { session_id: 'v2', tool_name: 'mcp__Reqall__upsert_record', tool_input: { kind: 'spec', title: 'SPEC: Intent flow' }, tool_response: [{ type: 'text', text: specResponse }] },
    env,
  );
  assert.equal(runHook('stop', { session_id: 'v2', stop_hook_active: true }, env), null, 'no block_at: another hook blocked');
  assert.equal(runHook('stop', { session_id: 'v2', stop_hook_active: false }, env).decision, 'block');
  runHook(
    'reqall-track',
    {
      session_id: 'v2',
      tool_name: 'mcp__Reqall__upsert_record',
      tool_input: { kind: 'todo', title: 'TASK: gap' },
      tool_response: { ok: true, data: { action: 'created', record: { id: 9003, kind: 'todo', title: 'TASK: gap' }, links: [{ target_id: 4695, relationship: 'blocks', action: 'existing' }] } },
    },
    env,
  );
  assert.equal(runHook('stop', { session_id: 'v2', stop_hook_active: true }, env), null);
  assert.doesNotMatch(runHook('pre-compact', { session_id: 'v2' }, env).hookSpecificOutput.additionalContext, /#4695/);
});

test('a failed or errored link result does not count as reconciliation', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  runHook(
    'reqall-track',
    { session_id: 'v3', tool_name: 'mcp__Reqall__upsert_record', tool_input: { kind: 'spec' }, tool_response: [{ type: 'text', text: specResponse }] },
    env,
  );
  runHook('stop', { session_id: 'v3', stop_hook_active: false }, env);
  runHook(
    'reqall-track',
    {
      session_id: 'v3',
      tool_name: 'mcp__Reqall__upsert_record',
      tool_input: { kind: 'work' },
      tool_response: { ok: true, data: { record: { id: 9004, kind: 'work', title: 'W' }, links: [{ target_id: 4695, relationship: 'implements', action: 'error', error: 'boom' }] } },
    },
    env,
  );
  assert.equal(runHook('stop', { session_id: 'v3', stop_hook_active: true }, env).decision, 'block');
});

test('intent-track accepts an object response, the claude.ai namespace, and de-duplicates by id', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data };
  const base = { session_id: 'i2', tool_name: 'mcp__Reqall__upsert_record' };
  runHook('reqall-track', { ...base, tool_input: { kind: 'arch', title: 'ARCH: X' }, tool_response: JSON.parse(specResponse) }, env);
  runHook(
    'reqall-track',
    {
      ...base,
      tool_input: { id: 4695, body: 'updated' },
      tool_response: { structuredContent: { ok: true, data: { action: 'updated', record: { id: 4695, kind: 'spec', title: 'SPEC: Intent flow v2' } } } },
    },
    env,
  );
  const pc = runHook('pre-compact', { session_id: 'i2' }, env);
  const ctx = pc.hookSpecificOutput.additionalContext;
  assert.match(ctx, /#4695 spec "SPEC: Intent flow v2"/);
  assert.equal(ctx.match(/#4695/g).length, 1, 'same record listed once');
});

test('intent-track ignores non-intent kinds and other tools', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data };
  const todo = JSON.stringify({ ok: true, data: { action: 'created', record: { id: 7, kind: 'todo', title: 'TASK: x' } } });
  runHook(
    'reqall-track',
    { session_id: 'i3', tool_name: 'mcp__plugin_reqall_reqall__upsert_record', tool_input: { kind: 'todo' }, tool_response: [{ type: 'text', text: todo }] },
    env,
  );
  runHook(
    'reqall-track',
    { session_id: 'i3', tool_name: 'mcp__plugin_reqall_reqall__upsert_link', tool_input: {}, tool_response: specResponse },
    env,
  );
  const pc = runHook('pre-compact', { session_id: 'i3' }, env);
  assert.doesNotMatch(pc.hookSpecificOutput.additionalContext, /Intent records/);
});

test('intent-track falls back to tool_input when the response carries no record', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data };
  runHook(
    'reqall-track',
    { session_id: 'i4', tool_name: 'mcp__plugin_reqall_reqall__upsert_record', tool_input: { id: 42, kind: 'spec', title: 'SPEC: from input' }, tool_response: 'ok' },
    env,
  );
  const pc = runHook('pre-compact', { session_id: 'i4' }, env);
  assert.match(pc.hookSpecificOutput.additionalContext, /#42 spec "SPEC: from input"/);
});

test('intent-track records get_record reads as consulted; consulted alone does not force a persist', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  runHook(
    'reqall-track',
    {
      session_id: 'c1',
      tool_name: 'mcp__plugin_reqall_reqall__get_record',
      tool_input: { id: 4695 },
      tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data: { record: { id: 4695, kind: 'spec', title: 'SPEC: Intent flow' } } }) }],
    },
    env,
  );
  const stop = runHook('stop', { session_id: 'c1', stop_hook_active: false }, env);
  assert.equal(stop, null, 'reading a spec is not session activity');
  const pc = runHook('pre-compact', { session_id: 'c1' }, env);
  const ctx = pc.hookSpecificOutput.additionalContext;
  assert.match(ctx, /consulted this session: #4695 spec "SPEC: Intent flow"/);
  assert.doesNotMatch(ctx, /written this session/);
});

test('intent-track ignores get_record of non-intent kinds and never trusts tool_input.kind for reads', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data };
  runHook(
    'reqall-track',
    {
      session_id: 'c2',
      tool_name: 'mcp__Reqall__get_record',
      tool_input: { id: 7, kind: 'spec' },
      tool_response: { ok: true, data: { record: { id: 7, kind: 'todo', title: 'TASK: x' } } },
    },
    env,
  );
  runHook('reqall-track', { session_id: 'c2', tool_name: 'mcp__Reqall__get_record', tool_input: { id: 8 }, tool_response: 'ok' }, env);
  const pc = runHook('pre-compact', { session_id: 'c2' }, env);
  assert.doesNotMatch(pc.hookSpecificOutput.additionalContext, /Intent records|consulted/);
});

test('a write is sticky over a read for the same id, in either order', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  const rec = { id: 4695, kind: 'spec', title: 'SPEC: Intent flow' };
  const read = { session_id: 'w1', tool_name: 'mcp__plugin_reqall_reqall__get_record', tool_input: { id: 4695 }, tool_response: { data: { record: rec } } };
  const write = { session_id: 'w1', tool_name: 'mcp__plugin_reqall_reqall__upsert_record', tool_input: { id: 4695, body: 'x' }, tool_response: { data: { action: 'updated', record: rec } } };
  runHook('reqall-track', write, env);
  runHook('reqall-track', read, env);
  const pc = runHook('pre-compact', { session_id: 'w1' }, env);
  const ctx = pc.hookSpecificOutput.additionalContext;
  assert.match(ctx, /written this session: #4695/);
  assert.doesNotMatch(ctx, /consulted this session/);
  assert.equal(ctx.match(/#4695/g).length, 1);
});

test('pre-compact marks intents handed off; stop then asks to verify rather than reconcile again', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  runHook(
    'reqall-track',
    { session_id: 'h1', tool_name: 'mcp__plugin_reqall_reqall__upsert_record', tool_input: { kind: 'spec', title: 'SPEC: Intent flow' }, tool_response: [{ type: 'text', text: specResponse }] },
    env,
  );
  const pc = runHook('pre-compact', { session_id: 'h1' }, env);
  assert.match(pc.hookSpecificOutput.additionalContext, /written this session: #4695/);
  const stop = runHook('stop', { session_id: 'h1', stop_hook_active: false }, env);
  assert.equal(stop.decision, 'block', 'handed-off intent is still persistable work');
  assert.match(stop.reason, /already handed to persist before compaction: #4695/);
  assert.match(stop.reason, /do NOT create a second work record/);
  assert.match(stop.reason, /Add any missing link between those existing records with reconcile \(links\), or on an older server inline via upsert_record \(id \+ links\)/);
  assert.doesNotMatch(stop.reason, /Intent records written this session/);
});

test('a fresh write after hand-off clears the handed-off mark', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  const write = { session_id: 'h2', tool_name: 'mcp__plugin_reqall_reqall__upsert_record', tool_input: { kind: 'spec', title: 'SPEC: Intent flow' }, tool_response: [{ type: 'text', text: specResponse }] };
  runHook('reqall-track', write, env);
  runHook('pre-compact', { session_id: 'h2' }, env);
  runHook('reqall-track', write, env);
  const stop = runHook('stop', { session_id: 'h2', stop_hook_active: false }, env);
  assert.match(stop.reason, /Intent records written this session: #4695/);
  assert.doesNotMatch(stop.reason, /already handed/);
});

test('pre-compact instructs persist before compaction', () => {
  const out = runHook('pre-compact', { hook_event_name: 'PreCompact', session_id: 's8' });
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreCompact');
  assert.match(out.hookSpecificOutput.additionalContext, /persist/i);
});

test('project name falls back to git remote when env unset', () => {
  const result = spawnSync(
    process.execPath,
    [join(root, 'dist', 'src', 'hooks', 'session-start.js')],
    {
      input: JSON.stringify({ cwd: root }),
      encoding: 'utf-8',
      cwd: root,
      env: { ...process.env, REQALL_PROJECT_NAME: '' },
    },
  );
  assert.equal(result.status, 0);
  const out = JSON.parse(result.stdout.trim());
  assert.match(out.hookSpecificOutput.additionalContext, /ReqallSystem\/claude-plugin/);
});

test('index --json resolves the manifest from .claude-plugin', () => {
  const result = spawnSync(
    process.execPath,
    [join(root, 'dist', 'src', 'index.js'), '--json'],
    { encoding: 'utf-8' },
  );
  assert.equal(result.status, 0, `index --json exited ${result.status}: ${result.stderr}`);
  const manifest = JSON.parse(result.stdout);
  assert.equal(manifest.name, 'reqall');
  assert.equal(manifest.dir, root);
});

function runAuthHeaders(env) {
  const result = spawnSync(process.execPath, [join(root, 'dist', 'src', 'auth-headers.js')], {
    encoding: 'utf-8',
    env: { ...process.env, REQALL_API_KEY: undefined, ...env },
  });
  assert.equal(result.status, 0, `auth-headers exited ${result.status}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

test('auth-headers emits no Authorization when REQALL_API_KEY is unset, so OAuth can run', () => {
  assert.deepEqual(runAuthHeaders({}), {});
});

test('auth-headers treats a blank REQALL_API_KEY as unset', () => {
  assert.deepEqual(runAuthHeaders({ REQALL_API_KEY: '   ' }), {});
});

test('auth-headers emits a bearer token when REQALL_API_KEY is set', () => {
  assert.deepEqual(runAuthHeaders({ REQALL_API_KEY: 'rq_test' }), { Authorization: 'Bearer rq_test' });
});

test('project name falls back to the machine project when not a git repo', () => {
  const dir = dataDir();
  const result = spawnSync(
    process.execPath,
    [join(root, 'dist', 'src', 'hooks', 'session-start.js')],
    {
      input: JSON.stringify({ cwd: dir }),
      encoding: 'utf-8',
      cwd: dir,
      env: { ...process.env, REQALL_PROJECT_NAME: '', REQALL_MACHINE_NAME: '' },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout.trim());
  assert.match(out.hookSpecificOutput.additionalContext, /project_name=\.machine\/[^/]+\/[^/\s:]+/);
  assert.match(out.hookSpecificOutput.additionalContext, /Reserved routing/);
});

test('REQALL_MACHINE_NAME overrides the hostname segment', () => {
  const dir = dataDir();
  const result = spawnSync(
    process.execPath,
    [join(root, 'dist', 'src', 'hooks', 'session-start.js')],
    {
      input: JSON.stringify({ cwd: dir }),
      encoding: 'utf-8',
      cwd: dir,
      env: { ...process.env, REQALL_PROJECT_NAME: '', REQALL_MACHINE_NAME: 'CI-Box' },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout.trim());
  assert.match(out.hookSpecificOutput.additionalContext, /project_name=\.machine\/ci-box\//);
});

test('post-tool ignores read-only Bash commands but counts mutating ones', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_DOC_INTERVAL_MIN: '0', REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  for (const command of ['git status', 'ls -la src', 'cat package.json', 'rg -n foo src/', 'git log --oneline -5', 'find . -name "*.ts" -newer package.json']) {
    assert.equal(runHook('post-tool', { session_id: 'b1', tool_name: 'Bash', tool_input: { command } }, env), null, command);
  }
  assert.equal(runHook('stop', { session_id: 'b1', stop_hook_active: false }, env), null, 'read-only shell is not activity');
  for (const command of ['npm run build', 'git merge feat/x', 'cat a > b', 'ls && rm -rf dist', 'echo $(date) | tee log', 'find . -name "*.tmp" -delete', 'find src -type f -exec chmod +x {} +']) {
    assert.notEqual(runHook('post-tool', { session_id: 'b2', tool_name: 'Bash', tool_input: { command } }, env), null, command);
  }
  assert.equal(runHook('stop', { session_id: 'b2', stop_hook_active: false }, env).decision, 'block');
});

test('post-tool treats successful Git bookkeeping as operational, not activity (record 4982)', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_DOC_INTERVAL_MIN: '0', REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  const ok = { stdout: '', stderr: '', interrupted: false };
  const bookkeeping = [
    'git add -A',
    'git commit -m "Address review findings"',
    'git push -u origin feat/x',
    'git fetch --all --prune',
    'git pull --ff-only origin main',
    'git add -A && git commit -m "chore: bump" && git push',
    'gh pr create --fill',
    'gh pr merge 14 --merge --delete-branch',
  ];
  for (const command of bookkeeping) {
    assert.equal(runHook('post-tool', { session_id: 'g1', tool_name: 'Bash', tool_input: { command }, tool_response: ok }, env), null, command);
  }
  for (const command of ['gh pr view 14 --json state', 'gh pr checks 14', 'git ls-files src', 'git config --get remote.origin.url', 'git worktree list']) {
    assert.equal(runHook('post-tool', { session_id: 'g1', tool_name: 'Bash', tool_input: { command }, tool_response: ok }, env), null, command);
  }
  assert.equal(runHook('stop', { session_id: 'g1', stop_hook_active: false }, env), null, 'bookkeeping alone is not activity');

  // A failed call arrives as PostToolUseFailure (Claude Code never sends it
  // as PostToolUse); it is activity whatever the command, and the injected
  // context names that event.
  for (const command of ['git push', 'git add -A && git commit -m x && git push', 'npm run build']) {
    const out = runHook('post-tool', { session_id: 'g4', hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command }, error: 'exit 1' }, env);
    assert.notEqual(out, null, command);
    assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUseFailure');
  }
  assert.equal(runHook('stop', { session_id: 'g4', stop_hook_active: false }, env).decision, 'block', 'a failed push is activity');
  assert.notEqual(runHook('post-tool', { session_id: 'g5', hook_event_name: 'PostToolUseFailure', tool_name: 'Edit', tool_input: { file_path: 'a.ts' }, error: 'old_string not found' }, env), null, 'a failed edit is still activity');

  // Anything the text cannot vouch for stays mutating: flagged PostToolUse
  // payloads, other shell syntax, Git global options and aliases,
  // hook/transport overrides.
  const conservative = [
    ['git commit -m x', { stdout: '', stderr: 'nothing to commit', interrupted: true }],
    ['git push', { stdout: '', stderr: 'rejected', exit_code: 1 }],
    ['git add -A; git commit -m x', ok],
    ['git add -A && npm test', ok],
    ['git commit -m x || echo failed', ok],
    ['git push 2>&1', ok],
    ['git commit -m "$(date)"', ok],
    ['git -C ../other push', ok],
    ['git --no-pager commit -m x', ok],
    ['git -c core.hooksPath=/tmp/h commit -m x', ok],
    ['git push --receive-pack=/tmp/evil origin main', ok],
    ['git cm x', ok],
    ['git merge feat/x', ok],
    ['git rebase main', ok],
    ['git stash', ok],
    ['gh pr edit 14 --title x', ok],
    ['gh api -X DELETE repos/o/r', ok],
  ];
  for (const [command, tool_response] of conservative) {
    assert.notEqual(runHook('post-tool', { session_id: 'g2', tool_name: 'Bash', tool_input: { command }, tool_response }, env), null, command);
  }
  assert.equal(runHook('stop', { session_id: 'g2', stop_hook_active: false }, env).decision, 'block');
});

test('stop persist reason is short and leaves the rules to the persist skill', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  runHook('post-tool', { session_id: 'g3', tool_name: 'Edit', tool_input: { file_path: 'a.ts' } }, env);
  const out = runHook('stop', { session_id: 'g3', stop_hook_active: false }, env);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /^\[reqall\] Unpersisted work: run the reqall:persist skill with project_name="TestProj"/);
  assert.match(out.reason, /say "Nothing to persist\." and finish/);
  assert.ok(out.reason.length < 320, `reason is ${out.reason.length} chars`);
  const skill = readFileSync(join(root, 'skills', 'persist', 'SKILL.md'), 'utf8');
  assert.match(skill, /Git bookkeeping/, 'the bookkeeping rule lives in the skill the reason points to');
});

test('reqall-track remembers upsert_project and subscribe_project; user-prompt-submit then asks the model to poll', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_INTENT_INTERVAL_MIN: '0', REQALL_API_KEY: '' };
  const prompt = { session_id: 'sub1', prompt: 'please refactor the upload endpoint and add tests for it' };
  const before = runHook('user-prompt-submit', prompt, env);
  assert.doesNotMatch(before.hookSpecificOutput.additionalContext, /poll_subscriptions/, 'not subscribed yet');
  runHook(
    'reqall-track',
    { session_id: 'sub1', tool_name: 'mcp__plugin_reqall_reqall__upsert_project', tool_input: { name: 'TestProj' }, tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data: { action: 'created_or_found', project: { id: 1286, name: 'TestProj' } } }) }] },
    env,
  );
  runHook(
    'reqall-track',
    { session_id: 'sub1', tool_name: 'mcp__plugin_reqall_reqall__subscribe_project', tool_input: { project_id: 1286, subscriber: 'sub1' }, tool_response: { ok: true, data: { action: 'created', subscription: { id: 3, project_id: 1286, subscriber: 'sub1', cursor: 74 } } } },
    env,
  );
  runHook(
    'reqall-track',
    { session_id: 'sub1', tool_name: 'mcp__plugin_reqall_reqall__upsert_record', tool_input: { kind: 'todo' }, tool_response: { ok: true, data: { record: { id: 555, kind: 'todo', title: 'T' } } } },
    env,
  );
  const after = runHook('user-prompt-submit', { session_id: 'sub1', prompt: 'ok' }, env);
  const ctx = after.hookSpecificOutput.additionalContext;
  assert.match(ctx, /poll_subscriptions/);
  assert.match(ctx, /subscriber="sub1"/);
  assert.match(ctx, /project_id=1286/);
  assert.match(ctx, /#555/, 'own writes are named so the model can skip actor=self events');
  assert.doesNotMatch(ctx, /reqall:intend/, 'a short acknowledgement gets the poll line only');
  assert.equal(runHook('user-prompt-submit', { session_id: 'sub1', prompt: '/reqall:review' }, env), null, 'slash commands never poll');
});

test('session-start asks the context skill to subscribe once, with the session id', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_API_KEY: '' };
  const first = runHook('session-start', { session_id: 'ss1', cwd: root }, env);
  assert.match(first.hookSpecificOutput.additionalContext, /subscribe_project .*subscriber="ss1"/);
  assert.match(first.hookSpecificOutput.additionalContext, /session_id="ss1"/);
  // A pollable subscription needs a verified project identity.
  runHook('reqall-track', { session_id: 'ss1', tool_name: 'mcp__Reqall__upsert_project', tool_input: { name: 'TestProj' }, tool_response: { ok: true, data: { project: { id: 7, name: 'TestProj' } } } }, env);
  runHook(
    'reqall-track',
    { session_id: 'ss1', tool_name: 'mcp__Reqall__subscribe_project', tool_input: { project_id: 7 }, tool_response: { ok: true, data: { subscription: { project_id: 7 } } } },
    env,
  );
  const compact = runHook('session-start', { session_id: 'ss1', cwd: root, source: 'compact' }, env);
  assert.doesNotMatch(compact.hookSpecificOutput.additionalContext, /subscribe_project/, 'already subscribed');
});

test('user-prompt-submit remembers a labelled project_name= selection for non-repo sessions', () => {
  const data = dataDir();
  const dir = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PROJECT_NAME: '', REQALL_INTENT_INTERVAL_MIN: '0', REQALL_API_KEY: '' };
  runHook('user-prompt-submit', { session_id: 'pp1', cwd: dir, prompt: 'work in project_name=acme/widgets please, add the parser' }, env);
  const out = runHook('session-start', { session_id: 'pp1', cwd: dir }, env);
  assert.match(out.hookSpecificOutput.additionalContext, /project_name=acme\/widgets/);
  // Prose paths are never a project.
  runHook('user-prompt-submit', { session_id: 'pp2', cwd: dir, prompt: 'edit src/auth.py and the project/README please' }, env);
  assert.match(runHook('session-start', { session_id: 'pp2', cwd: dir }, env).hookSpecificOutput.additionalContext, /project_name=\.machine\//);
  // Git origin still wins over the prompt.
  runHook('user-prompt-submit', { session_id: 'pp3', cwd: root, prompt: 'project_name=acme/widgets: refactor the hooks' }, env);
  assert.match(runHook('session-start', { session_id: 'pp3', cwd: root }, env).hookSpecificOutput.additionalContext, /ReqallSystem\/claude-plugin/);
  // Sentence punctuation after an unquoted value is prose, not part of the name.
  for (const [i, prompt] of ['project_name=acme/widgets: refactor the hooks', 'use project_name=acme/widgets. Then add tests', 'in project: acme/widgets, add tests'].entries()) {
    const sid = `pp4-${i}`;
    runHook('user-prompt-submit', { session_id: sid, cwd: dir, prompt }, env);
    assert.match(runHook('session-start', { session_id: sid, cwd: dir }, env).hookSpecificOutput.additionalContext, /project_name=acme\/widgets: \(1\)/, prompt);
  }
});

test('session-end removes every state file for the session and leaves other sessions alone', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_DOC_INTERVAL_MIN: '0', REQALL_API_KEY: '' };
  runHook('post-tool', { session_id: 'e1', tool_name: 'Write', tool_input: { file_path: '/a' } }, env);
  runHook('post-tool', { session_id: 'e2', tool_name: 'Write', tool_input: { file_path: '/a' } }, env);
  runHook('reqall-track', { session_id: 'e1', tool_name: 'mcp__Reqall__upsert_record', tool_input: { kind: 'spec' }, tool_response: specResponse }, env);
  assert.ok(readdirSync(data).some((f) => f.endsWith('-e1')));
  assert.equal(runHook('session-end', { session_id: 'e1', reason: 'exit' }, env), null);
  assert.ok(!readdirSync(data).some((f) => f.endsWith('-e1')), 'e1 files gone');
  assert.ok(readdirSync(data).some((f) => f.endsWith('-e2')), 'e2 files kept');
});

test('portable naming: API-key rebinding releases the old cursor and caches the new id', async () => {
  const data = dataDir();
  const cwd = dataDir();
  writeFileSync(join(cwd, '.reqall.yml'), 'project: local/initial\n');
  const calls = [];
  const { server, url } = await mockServer({
    upsert_project: (a) => ({ project: { id: a.name === 'local/initial' ? 1 : 2, name: a.name } }),
    subscribe_project: (a) => ({ subscription: a }),
    unsubscribe_project: () => ({ removed: 1 }),
    poll_subscriptions: () => ({ results: [] }),
  }, calls);
  try {
    const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PROJECT_NAME: '', REQALL_WORKSPACE_ROOT: cwd, REQALL_API_KEY: 'rq_test', REQALL_URL: url };
    const input = { cwd, session_id: 'portable-api' };
    await runHookAsync('user-prompt-submit', { ...input, prompt: 'ok' }, env);
    calls.length = 0;
    await runHookAsync('user-prompt-submit', { ...input, prompt: 'project=chosen/next' }, env);
    assert.deepEqual(calls.map(c => c.name), ['upsert_project', 'unsubscribe_project', 'subscribe_project', 'poll_subscriptions']);
    assert.equal(calls[1].args.project_id, 1);
    assert.equal(calls[2].args.project_id, 2);
    const st = JSON.parse(readFileSync(join(data, 'state-portable-api'), 'utf8'));
    assert.equal(st.project_id, 2);
    assert.equal(st.subscribed_project_name, 'chosen/next');
    calls.length = 0;
    await runHookAsync('user-prompt-submit', { ...input, prompt: 'continue' }, env);
    assert.deepEqual(calls.map(c => c.name), ['poll_subscriptions']);
    assert.equal(calls[0].args.project_id, 2);
  } finally { server.close(); }
});

/** Minimal Reqall MCP server: tools/call over JSON-RPC, canned per tool. */
function mockServer(handlers, calls) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const rpc = JSON.parse(body);
      const { name, arguments: args } = rpc.params;
      calls.push({ name, args, auth: req.headers.authorization });
      const data = handlers[name] ? handlers[name](args) : undefined;
      const payload =
        data === undefined
          ? { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: `Unknown tool: ${name}` } }
          : { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, data }) }], structuredContent: { ok: true, data } } };
      if (handlers.__sse) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

const poll = (events, has_more = false) => ({
  results: [{ subscription: { id: 3, project_id: 1286, project_name: 'TestProj', subscriber: 'k1', cursor: 74 }, events, has_more, next_cursor: 74 }],
  total_events: events.length,
});
const ev = (action, record_id, extra = {}) => ({ id: 1, project_id: 1286, action, record_id, kind: 'todo', title: 'T', actor: 'other', ...extra });

test('API-key mode: the hook binds, subscribes once, polls each prompt, and injects other sessions\' changes', async () => {
  const data = dataDir();
  const calls = [];
  let events = [];
  const { server, url } = await mockServer(
    {
      upsert_project: (a) => ({ action: 'created_or_found', project: { id: 1286, name: a.name } }),
      subscribe_project: (a) => ({ action: 'created', subscription: { project_id: a.project_id, subscriber: a.subscriber, cursor: 74 } }),
      poll_subscriptions: () => poll(events),
      unsubscribe_project: () => ({ removed: 1 }),
    },
    calls,
  );
  try {
    const env = { CLAUDE_PLUGIN_DATA: data, REQALL_API_KEY: 'rq_test', REQALL_URL: url, REQALL_INTENT_INTERVAL_MIN: '0' };
    const quiet = await runHookAsync('user-prompt-submit', { session_id: 'k1', prompt: 'implement the widget and its tests' }, env);
    assert.deepEqual(calls.map((c) => c.name), ['upsert_project', 'subscribe_project', 'poll_subscriptions']);
    assert.equal(calls[0].auth, 'Bearer rq_test');
    assert.deepEqual(calls[1].args, { project_id: 1286, subscriber: 'k1' });
    assert.deepEqual(calls[2].args, { subscriber: 'k1', project_id: 1286, limit: 20 });
    assert.doesNotMatch(quiet.hookSpecificOutput.additionalContext, /Reqall updates/, 'quiet poll injects nothing');
    assert.doesNotMatch(quiet.hookSpecificOutput.additionalContext, /poll_subscriptions/, 'hook polled itself; model is not asked to');

    runHook('reqall-track', { session_id: 'k1', tool_name: 'mcp__Reqall__upsert_record', tool_input: { kind: 'todo' }, tool_response: { ok: true, data: { record: { id: 5, kind: 'todo', title: 'Mine' } } } }, env);
    calls.length = 0;
    events = [ev('record.created', 5, { actor: 'self', title: 'My own write' }), ev('record.updated', 6, { title: 'Teammate change', kind: 'spec' }), ev('record.updated', 7, { actor: 'self', title: 'Other session of mine' })];
    const second = await runHookAsync('user-prompt-submit', { session_id: 'k1', prompt: 'thanks, continue' }, env);
    assert.deepEqual(calls.map((c) => c.name), ['poll_subscriptions'], 'already bound and subscribed');
    const ctx = second.hookSpecificOutput.additionalContext;
    assert.match(ctx, /## Reqall updates since last turn/);
    assert.match(ctx, /TestProj: record.updated #6 \[spec\]: Teammate change/);
    assert.match(ctx, /#7 \[todo\] \(you, another session\): Other session of mine/);
    assert.doesNotMatch(ctx, /My own write/);

    // #5's own events were delivered, so a later self event for it is another session of this account.
    events = [ev('record.updated', 5, { actor: 'self', title: 'Edited from another session' })];
    const third = await runHookAsync('user-prompt-submit', { session_id: 'k1', prompt: 'thanks, continue' }, env);
    assert.match(third.hookSpecificOutput.additionalContext, /#5 \[todo\] \(you, another session\): Edited from another session/);
    // Writing it again re-arms the filter for that write.
    runHook('reqall-track', { session_id: 'k1', tool_name: 'mcp__Reqall__upsert_record', tool_input: { id: 5 }, tool_response: { ok: true, data: { record: { id: 5, kind: 'todo', title: 'Mine' } } } }, env);
    events = [ev('record.updated', 5, { actor: 'self', title: 'My own edit' })];
    const fourth = await runHookAsync('user-prompt-submit', { session_id: 'k1', prompt: 'thanks, continue' }, env);
    assert.equal(fourth, null, 'own edit filtered again: quiet poll, short prompt, nothing to inject');

    calls.length = 0;
    await runHookAsync('session-end', { session_id: 'k1', reason: 'exit' }, env);
    assert.deepEqual(calls.map((c) => c.name), ['unsubscribe_project'], 'hook-owned cursor released at session end');
    assert.deepEqual(calls[0].args, { project_id: 1286, subscriber: 'k1' });
  } finally {
    server.close();
  }
});

test('API-key mode: an older server without subscription tools is detected once and left alone', async () => {
  const data = dataDir();
  const calls = [];
  const { server, url } = await mockServer(
    { __sse: true, upsert_project: (a) => ({ action: 'created_or_found', project: { id: 1, name: a.name } }) },
    calls,
  );
  try {
    const env = { CLAUDE_PLUGIN_DATA: data, REQALL_API_KEY: 'rq_test', REQALL_URL: url, REQALL_INTENT_INTERVAL_MIN: '0' };
    await runHookAsync('user-prompt-submit', { session_id: 'k2', prompt: 'implement the widget and its tests' }, env);
    assert.deepEqual(calls.map((c) => c.name), ['upsert_project', 'subscribe_project']);
    calls.length = 0;
    const out = await runHookAsync('user-prompt-submit', { session_id: 'k2', prompt: 'and now implement the other widget as well please' }, env);
    assert.deepEqual(calls, [], 'no further network once unsupported');
    assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /poll_subscriptions|Reqall updates/);
  } finally {
    server.close();
  }
});

test('API-key mode: an unreachable server fails open with the intent nudge intact', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_API_KEY: 'rq_test', REQALL_URL: 'http://127.0.0.1:9', REQALL_INTENT_INTERVAL_MIN: '0' };
  const out = runHook('user-prompt-submit', { session_id: 'k3', prompt: 'implement the widget and its tests' }, env);
  assert.match(out.hookSpecificOutput.additionalContext, /reqall:intend/);
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /Reqall updates/);
});

test('REQALL_POLL_INTERVAL_MIN throttles the poll instruction', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_INTENT_INTERVAL_MIN: '0', REQALL_POLL_INTERVAL_MIN: '30', REQALL_API_KEY: '' };
  // A pollable subscription needs a verified project identity.
  runHook('reqall-track', { session_id: 't1', tool_name: 'mcp__Reqall__upsert_project', tool_input: { name: 'TestProj' }, tool_response: { ok: true, data: { project: { id: 7, name: 'TestProj' } } } }, env);
  runHook('reqall-track', { session_id: 't1', tool_name: 'mcp__Reqall__subscribe_project', tool_input: { project_id: 7 }, tool_response: { ok: true, data: { subscription: { project_id: 7 } } } }, env);
  assert.match(runHook('user-prompt-submit', { session_id: 't1', prompt: 'hi' }, env).hookSpecificOutput.additionalContext, /poll_subscriptions/);
  assert.equal(runHook('user-prompt-submit', { session_id: 't1', prompt: 'hi' }, env), null, 'throttled');
});

test('reqall-track counts an upsert_link repair toward reconciliation, so the verification pass clears the intent', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  runHook('reqall-track', { session_id: 'l1', tool_name: 'mcp__plugin_reqall_reqall__upsert_record', tool_input: { kind: 'spec', title: 'SPEC: Intent flow' }, tool_response: [{ type: 'text', text: specResponse }] }, env);
  assert.equal(runHook('stop', { session_id: 'l1', stop_hook_active: false }, env).decision, 'block');
  // The inline link failed; persist repaired it with upsert_link as the skill says.
  runHook(
    'reqall-track',
    { session_id: 'l1', tool_name: 'mcp__plugin_reqall_reqall__upsert_record', tool_input: { kind: 'work', title: 'WORK: x', links: [{ target_id: 4695, relationship: 'implements' }] }, tool_response: { ok: true, data: { action: 'created', record: { id: 9003, kind: 'work', title: 'WORK: x' }, links: [{ target_id: 4695, relationship: 'implements', action: 'error', error: 'timeout' }] } } },
    env,
  );
  runHook(
    'reqall-track',
    { session_id: 'l1', tool_name: 'mcp__plugin_reqall_reqall__upsert_link', tool_input: { source_id: 9003, source_table: 'records', target_id: 4695, target_table: 'records', relationship: 'implements' }, tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data: { action: 'created', link: { id: 77, source_id: 9003, source_table: 'records', target_id: 4695, target_table: 'records', relationship: 'implements' } } }) }] },
    env,
  );
  assert.equal(runHook('stop', { session_id: 'l1', stop_hook_active: true }, env), null, 'repaired link covers the intent: no re-block');
  // A failed or unrelated link does not.
  runHook('reqall-track', { session_id: 'l2', tool_name: 'mcp__Reqall__upsert_record', tool_input: { kind: 'spec', title: 'SPEC: Intent flow' }, tool_response: [{ type: 'text', text: specResponse }] }, env);
  assert.equal(runHook('stop', { session_id: 'l2', stop_hook_active: false }, env).decision, 'block');
  runHook('reqall-track', { session_id: 'l2', tool_name: 'mcp__Reqall__upsert_link', tool_input: { source_id: 1, source_table: 'records', target_id: 4695, target_table: 'records', relationship: 'implements' }, tool_response: { ok: false, error: 'forbidden' } }, env);
  runHook('reqall-track', { session_id: 'l2', tool_name: 'mcp__Reqall__upsert_link', tool_input: { source_id: 1, source_table: 'records', target_id: 4695, target_table: 'records', relationship: 'related' }, tool_response: { ok: true, data: { action: 'created', link: { id: 78, source_id: 1, target_id: 4695, relationship: 'related' } } } }, env);
  // A project whose id collides with the intent's, or a self-link, is not coverage either.
  runHook('reqall-track', { session_id: 'l2', tool_name: 'mcp__Reqall__upsert_link', tool_input: { source_id: 1, source_table: 'records', target_id: 4695, target_table: 'projects', relationship: 'implements' }, tool_response: { ok: true, data: { action: 'created', link: { id: 79, source_id: 1, target_id: 4695, target_table: 'projects', relationship: 'implements' } } } }, env);
  runHook('reqall-track', { session_id: 'l2', tool_name: 'mcp__Reqall__upsert_link', tool_input: { source_id: 4695, source_table: 'records', target_id: 4695, target_table: 'records', relationship: 'implements' }, tool_response: { ok: true, data: { action: 'created', link: { id: 80, source_id: 4695, target_id: 4695, relationship: 'implements' } } } }, env);
  assert.equal(runHook('stop', { session_id: 'l2', stop_hook_active: true }, env).decision, 'block', 'failed, non-covering, cross-table, or self links leave the intent owed');
});

test('reqall-track binds the subscription name whichever tracker lands second (the hook runs async)', () => {
  const data = dataDir();
  const dir = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PROJECT_NAME: '', REQALL_INTENT_INTERVAL_MIN: '0', REQALL_API_KEY: '' };
  runHook('user-prompt-submit', { session_id: 'ao1', cwd: dir, prompt: 'work in project_name=acme/one please, add the parser' }, env);
  // subscribe_project's tracker finishes before upsert_project's.
  runHook('reqall-track', { session_id: 'ao1', cwd: dir, tool_name: 'mcp__Reqall__subscribe_project', tool_input: { project_id: 11, subscriber: 'ao1' }, tool_response: { ok: true, data: { subscription: { project_id: 11 } } } }, env);
  runHook('reqall-track', { session_id: 'ao1', cwd: dir, tool_name: 'mcp__Reqall__upsert_project', tool_input: { name: 'acme/one' }, tool_response: { ok: true, data: { project: { id: 11, name: 'acme/one' } } } }, env);
  const ctx = runHook('user-prompt-submit', { session_id: 'ao1', cwd: dir, prompt: 'now switch to project_name=acme/two and add the lexer' }, env).hookSpecificOutput.additionalContext;
  assert.match(ctx, /unsubscribe_project with project_id=11/, 'binding name known despite the reversed order');
  assert.doesNotMatch(ctx, /poll_subscriptions/);
});

test('OAuth mode: unknown subscription identity rebinds across prompt and session restart', () => {
  const data = dataDir();
  const cwd = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PROJECT_NAME: '', REQALL_WORKSPACE_ROOT: cwd, REQALL_API_KEY: '', REQALL_POLL_INTERVAL_MIN: '0' };
  const input = { session_id: 'unknown-sub', cwd };
  const trackProject = (id, name) => runHook('reqall-track', {
    ...input, tool_name: 'mcp__Reqall__upsert_project', tool_input: { name },
    tool_response: { ok: true, data: { project: { id, name } } },
  }, env);
  trackProject(17, 'old/name');
  trackProject(99, '.user');
  runHook('reqall-track', {
    ...input, tool_name: 'mcp__Reqall__subscribe_project', tool_input: { project_id: 17, subscriber: input.session_id },
    tool_response: { ok: true, data: { subscription: { project_id: 17 } } },
  }, env);
  const state = () => JSON.parse(readFileSync(join(data, 'state-unknown-sub'), 'utf8'));
  assert.equal(state().subscribed_project_name, undefined, 'interleaved upsert leaves the subscription identity unknown');
  const ctx = runHook('user-prompt-submit', { ...input, prompt: 'project_name=new/name' }, env).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(ctx, /poll_subscriptions/, 'never poll an unvalidated subscription');
  assert.match(ctx, /unsubscribe_project with project_id=17/);
  assert.doesNotMatch(ctx, /undefined/);
  assert.match(ctx, /unknown/);
  assert.match(ctx, /name="new\/name"/);
  assert.equal(state().project_id, undefined);
  assert.equal(state().prompt_project, 'new/name');
  assert.equal(state().subscribed_project_id, 17, 'keep the old cursor identity for release');
  for (const source of ['startup', 'compact']) {
    const context = runHook('session-start', { ...input, source }, env).hookSpecificOutput.additionalContext;
    assert.match(context, /project_name=new\/name/);
    assert.match(context, /unsubscribe_project with project_id=17/);
    assert.doesNotMatch(context, /undefined/);
    assert.match(context, /unknown/);
    assert.match(context, /subscribe_project with the new project_id/);
    assert.doesNotMatch(context, /poll_subscriptions/);
  }
  trackProject(18, 'new/name');
  runHook('reqall-track', {
    ...input, tool_name: 'mcp__Reqall__subscribe_project', tool_input: { project_id: 18, subscriber: input.session_id },
    tool_response: { ok: true, data: { subscription: { project_id: 18 } } },
  }, env);
  assert.match(runHook('user-prompt-submit', { ...input, prompt: 'ok' }, env).hookSpecificOutput.additionalContext, /poll_subscriptions .*project_id=18/);
  assert.doesNotMatch(runHook('session-start', { ...input, source: 'compact' }, env).hookSpecificOutput.additionalContext, /subscribe_project/);
});

test('OAuth mode: a later project_name= selection rebinds the subscription instead of polling the old project', () => {
  const data = dataDir();
  const dir = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_PROJECT_NAME: '', REQALL_INTENT_INTERVAL_MIN: '0', REQALL_API_KEY: '' };
  runHook('user-prompt-submit', { session_id: 'rb1', cwd: dir, prompt: 'work in project_name=acme/one please, add the parser' }, env);
  runHook('reqall-track', { session_id: 'rb1', cwd: dir, tool_name: 'mcp__Reqall__upsert_project', tool_input: { name: 'acme/one' }, tool_response: { ok: true, data: { action: 'created_or_found', project: { id: 11, name: 'acme/one' } } } }, env);
  runHook('reqall-track', { session_id: 'rb1', cwd: dir, tool_name: 'mcp__Reqall__subscribe_project', tool_input: { project_id: 11, subscriber: 'rb1' }, tool_response: { ok: true, data: { action: 'created', subscription: { project_id: 11, subscriber: 'rb1' } } } }, env);
  let ctx = runHook('user-prompt-submit', { session_id: 'rb1', cwd: dir, prompt: 'ok' }, env).hookSpecificOutput.additionalContext;
  assert.match(ctx, /poll_subscriptions .*project_id=11/);
  // Routing a preference to .user is not a project change.
  runHook('reqall-track', { session_id: 'rb1', cwd: dir, tool_name: 'mcp__Reqall__upsert_project', tool_input: { name: '.user' }, tool_response: { ok: true, data: { project: { id: 99, name: '.user' } } } }, env);
  ctx = runHook('user-prompt-submit', { session_id: 'rb1', cwd: dir, prompt: 'ok' }, env).hookSpecificOutput.additionalContext;
  assert.match(ctx, /poll_subscriptions .*project_id=11/, 'still bound to the selected project');
  // The selection changes: rebind, do not poll the stale binding.
  ctx = runHook('user-prompt-submit', { session_id: 'rb1', cwd: dir, prompt: 'now switch to project_name=acme/two and add the lexer' }, env).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(ctx, /poll_subscriptions/);
  assert.match(ctx, /unsubscribe_project with project_id=11 and subscriber="rb1"/);
  assert.match(ctx, /subscribe_project with the new project_id/);
  assert.match(ctx, /name="acme\/two"/);
  // Compaction sees the stale binding too, instead of assuming it is current.
  const compact = runHook('session-start', { session_id: 'rb1', cwd: dir, source: 'compact' }, env).hookSpecificOutput.additionalContext;
  assert.match(compact, /project_name=acme\/two/);
  assert.match(compact, /unsubscribe_project with project_id=11/);
  // Once the model rebinds, polling resumes on the new project.
  runHook('reqall-track', { session_id: 'rb1', cwd: dir, tool_name: 'mcp__Reqall__upsert_project', tool_input: { name: 'acme/two' }, tool_response: { ok: true, data: { project: { id: 12, name: 'acme/two' } } } }, env);
  runHook('reqall-track', { session_id: 'rb1', cwd: dir, tool_name: 'mcp__Reqall__subscribe_project', tool_input: { project_id: 12, subscriber: 'rb1' }, tool_response: { ok: true, data: { subscription: { project_id: 12 } } } }, env);
  ctx = runHook('user-prompt-submit', { session_id: 'rb1', cwd: dir, prompt: 'ok' }, env).hookSpecificOutput.additionalContext;
  assert.match(ctx, /poll_subscriptions .*project_id=12/);
  assert.doesNotMatch(runHook('session-start', { session_id: 'rb1', cwd: dir, source: 'compact' }, env).hookSpecificOutput.additionalContext, /subscribe_project/);
});

test('OAuth mode: own-write ids are retired once the model\'s poll has delivered their self events', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_INTENT_INTERVAL_MIN: '0', REQALL_API_KEY: '' };
  // A pollable subscription needs a verified project identity.
  runHook('reqall-track', { session_id: 'rt1', tool_name: 'mcp__Reqall__upsert_project', tool_input: { name: 'TestProj' }, tool_response: { ok: true, data: { project: { id: 7, name: 'TestProj' } } } }, env);
  runHook('reqall-track', { session_id: 'rt1', tool_name: 'mcp__Reqall__subscribe_project', tool_input: { project_id: 7 }, tool_response: { ok: true, data: { subscription: { project_id: 7 } } } }, env);
  runHook('reqall-track', { session_id: 'rt1', tool_name: 'mcp__Reqall__upsert_record', tool_input: { kind: 'todo' }, tool_response: { ok: true, data: { record: { id: 555, kind: 'todo', title: 'T' } } } }, env);
  runHook('reqall-track', { session_id: 'rt1', tool_name: 'mcp__Reqall__upsert_record', tool_input: { kind: 'todo' }, tool_response: { ok: true, data: { record: { id: 556, kind: 'todo', title: 'U' } } } }, env);
  assert.match(runHook('user-prompt-submit', { session_id: 'rt1', prompt: 'ok' }, env).hookSpecificOutput.additionalContext, /#555, #556/);
  runHook(
    'reqall-track',
    { session_id: 'rt1', tool_name: 'mcp__Reqall__poll_subscriptions', tool_input: { subscriber: 'rt1', project_id: 7 }, tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data: { results: [{ subscription: { project_id: 7 }, events: [{ action: 'record.created', record_id: 555, actor: 'self' }, { action: 'record.updated', record_id: 600, actor: 'other' }], has_more: false }] } }) }] },
    env,
  );
  let ctx = runHook('user-prompt-submit', { session_id: 'rt1', prompt: 'ok' }, env).hookSpecificOutput.additionalContext;
  assert.match(ctx, /#556/, 'undelivered own write still filtered');
  assert.doesNotMatch(ctx, /#555/, 'delivered own write retired so a later same-account edit shows');
  // A truncated page still retires what it delivered; the final page may never repeat the record.
  runHook(
    'reqall-track',
    { session_id: 'rt1', tool_name: 'mcp__Reqall__poll_subscriptions', tool_input: { subscriber: 'rt1', project_id: 7 }, tool_response: { ok: true, data: { results: [{ subscription: { project_id: 7 }, events: [{ action: 'record.created', record_id: 556, actor: 'self' }], has_more: true }] } } },
    env,
  );
  ctx = runHook('user-prompt-submit', { session_id: 'rt1', prompt: 'ok' }, env).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(ctx, /#556/, 'retired on first sight even with has_more');
});

test('session attribution: hooks name a sanitized claude:<session> label for writes, distinct from the subscriber', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_API_KEY: '', REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0', REQALL_INTENT_INTERVAL_MIN: '0', REQALL_DOC_INTERVAL_MIN: '0' };
  const start = runHook('session-start', { session_id: 'sa1', cwd: root }, env).hookSpecificOutput.additionalContext;
  assert.match(start, /subscriber="sa1"/, 'subscriber stays the raw session id');
  assert.match(start, /whose schema lists a session_id argument .*pass session_id="claude:sa1"; omit it when the schema has no such argument/);
  assert.match(start, /not the subscriber label/);

  // Unsupported characters are coerced to the server grammar; the prefix keeps the first char alphanumeric.
  const odd = runHook('session-start', { session_id: 'a b/c@d', cwd: root }, env).hookSpecificOutput.additionalContext;
  assert.match(odd, /session_id="claude:a-b-c-d"/);
  const none = runHook('session-start', { cwd: root }, env).hookSpecificOutput.additionalContext;
  assert.match(none, /session_id="claude:global"/);

  const nudge = runHook('user-prompt-submit', { session_id: 'sa1', prompt: 'please implement the widget and add tests for it' }, env).hookSpecificOutput.additionalContext;
  assert.match(nudge, /reqall:intend/);
  assert.match(nudge, /session_id="claude:sa1"/);

  const doc = runHook('post-tool', { session_id: 'sa1', tool_name: 'Edit', tool_input: { file_path: 'a.ts' } }, env).hookSpecificOutput.additionalContext;
  assert.match(doc, /reqall-documenter/);
  assert.match(doc, /Include this in the agent prompt verbatim: Write attribution: .*session_id="claude:sa1"/);

  const compact = runHook('pre-compact', { session_id: 'sa1', trigger: 'auto' }, env).hookSpecificOutput.additionalContext;
  assert.match(compact, /session_id="claude:sa1"/);

  const plan = runHook('plan-accepted', { session_id: 'sa1', tool_name: 'ExitPlanMode', tool_input: {}, tool_response: {} }, env).hookSpecificOutput.additionalContext;
  assert.match(plan, /reqall:intend/);
  assert.match(plan, /session_id="claude:sa1"/, 'an accepted plan leads straight to a write');

  const stop = runHook('stop', { session_id: 'sa1', stop_hook_active: false }, env);
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /session_id="claude:sa1"/);
});

test('session attribution: every skill or agent that can write to Reqall documents the label', () => {
  const writeTools = /mcp__(?:plugin_reqall_reqall|Reqall)__(?:remember|reconcile|upsert_record|upsert_link|delete_record|delete_link|delete_project|sleep_apply|merge_projects)/;
  const files = [
    ...readdirSync(join(root, 'skills')).map((d) => join('skills', d, 'SKILL.md')),
    ...readdirSync(join(root, 'agents')).map((f) => join('agents', f)),
  ];
  const writers = files.filter((f) => writeTools.test(readFileSync(join(root, f), 'utf-8')));
  assert.ok(writers.length >= 8, `expected the write skills and agent, found ${writers.join(', ')}`);
  for (const f of writers) {
    assert.match(readFileSync(join(root, f), 'utf-8'), /## Session attribution/, f);
  }
});

test('check skill: user-invoked, runs check_project, asks before writing and stops on an older server', () => {
  const skill = readFileSync(join(root, 'skills', 'check', 'SKILL.md'), 'utf-8');
  const frontmatter = skill.split('---', 3)[1];
  assert.match(frontmatter, /^name: check$/m);
  assert.match(frontmatter, /^disable-model-invocation: true$/m, 'it writes on the user\'s request only');
  for (const prefix of ['mcp__plugin_reqall_reqall__', 'mcp__Reqall__']) {
    for (const op of ['upsert_project', 'check_project', 'search', 'get_record', 'list_links', 'remember', 'reconcile', 'upsert_record', 'upsert_link', 'delete_link']) {
      assert.ok(frontmatter.includes(`  - ${prefix}${op}\n`), `${prefix}${op}`);
    }
    assert.ok(!frontmatter.includes(`${prefix}delete_record`), 'the skill never deletes a record');
    assert.ok(!frontmatter.includes(`${prefix}sleep_apply`));
  }
  assert.match(skill, /neither `reqall:reconcile` nor `reqall:check_project` is offered, the server\s+is older: say so and stop/);
  assert.match(skill, /ask once before writing/);
  assert.match(skill, /Do not add a link to make the check pass/);
  assert.match(skill, /Do not move private evidence into a wider audience/);
  assert.match(skill, /`blocked_by_total`/);
  // The evidence table must match the server's (reqall_net server/src/lib/link-rules.ts).
  assert.match(skill, /\| `todo`, `issue` \| `resolved`/);
  assert.match(skill, /\| `arch` \| `resolved` or `active` \|/);
  assert.match(skill, /\| `work` \| any status \|/);
  assert.match(skill, /\| `info`, `proc`, `test` \| any status except `inactive` \|/);
  assert.match(skill, /\| `spec` \| never/);
  // The sections every skill shares are the same text as in the other skills.
  const section = (text, name) => text.split(`## ${name}\n`)[1].split('\n## ')[0];
  const intend = readFileSync(join(root, 'skills', 'intend', 'SKILL.md'), 'utf-8');
  for (const name of ['Session attribution', 'Project identity', 'Automatic redaction', 'Duplicate check']) {
    assert.equal(section(skill, name), section(intend, name), name);
  }
});

test('OAuth mode: the poll instruction suppresses only own-label self events and falls back to own ids on older servers', () => {
  const data = dataDir();
  const env = { CLAUDE_PLUGIN_DATA: data, REQALL_INTENT_INTERVAL_MIN: '0', REQALL_API_KEY: '' };
  runHook('reqall-track', { session_id: 'sa2', tool_name: 'mcp__Reqall__upsert_project', tool_input: { name: 'TestProj' }, tool_response: { ok: true, data: { action: 'created_or_found', project: { id: 1286, name: 'TestProj' } } } }, env);
  runHook('reqall-track', { session_id: 'sa2', tool_name: 'mcp__Reqall__subscribe_project', tool_input: { project_id: 1286, subscriber: 'sa2' }, tool_response: { ok: true, data: { action: 'created', subscription: { id: 3, project_id: 1286, subscriber: 'sa2', cursor: 74 } } } }, env);
  runHook('reqall-track', { session_id: 'sa2', tool_name: 'mcp__Reqall__upsert_record', tool_input: { kind: 'todo', session_id: 'claude:sa2' }, tool_response: { ok: true, data: { record: { id: 555, kind: 'todo', title: 'T' } } } }, env);
  const ctx = runHook('user-prompt-submit', { session_id: 'sa2', prompt: 'ok' }, env).hookSpecificOutput.additionalContext;
  assert.match(ctx, /poll_subscriptions .*subscriber="sa2"/);
  assert.match(ctx, /Suppress an event only when actor=self AND its session_id equals "claude:sa2"/);
  assert.match(ctx, /no session_id field at all \(older server\), skip actor=self events for records #555 instead/);
  assert.match(ctx, /Keep null or other labels/);
});

test('API-key mode: attributed events hide only this session\'s label; null, other labels, and other sessions\' edits to own records show', async () => {
  const data = dataDir();
  const calls = [];
  let events = [];
  const { server, url } = await mockServer(
    {
      upsert_project: (a) => ({ action: 'created_or_found', project: { id: 1286, name: a.name } }),
      subscribe_project: (a) => ({ action: 'created', subscription: { project_id: a.project_id, subscriber: a.subscriber, cursor: 74 } }),
      poll_subscriptions: () => poll(events),
      unsubscribe_project: () => ({ removed: 1 }),
    },
    calls,
  );
  try {
    const env = { CLAUDE_PLUGIN_DATA: data, REQALL_API_KEY: 'rq_test', REQALL_URL: url, REQALL_INTENT_INTERVAL_MIN: '0' };
    await runHookAsync('user-prompt-submit', { session_id: 'k9', prompt: 'implement the widget and its tests' }, env);
    // The heuristic would hide every self event on #5; attribution must not.
    runHook('reqall-track', { session_id: 'k9', tool_name: 'mcp__Reqall__upsert_record', tool_input: { kind: 'todo', session_id: 'claude:k9' }, tool_response: { ok: true, data: { record: { id: 5, kind: 'todo', title: 'Mine' } } } }, env);
    events = [
      ev('record.created', 5, { actor: 'self', session_id: 'claude:k9', title: 'My own write' }),
      ev('record.updated', 5, { actor: 'self', session_id: 'claude:other-session', title: 'Same account, another Claude session, my record' }),
      ev('record.updated', 5, { actor: 'self', session_id: 'hermes:abc', title: 'Same account via Hermes' }),
      ev('record.updated', 5, { actor: 'self', session_id: null, title: 'Unattributed same-account write' }),
      ev('record.updated', 6, { actor: 'other', session_id: null, title: 'Teammate change' }),
      ev('record.updated', 7, { actor: 'other', session_id: 'claude:k9', title: 'Never trust the label without actor=self' }),
    ];
    const out = await runHookAsync('user-prompt-submit', { session_id: 'k9', prompt: 'thanks, continue' }, env);
    const ctx = out.hookSpecificOutput.additionalContext;
    assert.doesNotMatch(ctx, /My own write/);
    assert.match(ctx, /#5 \[todo\] \(you, another session\): Same account, another Claude session, my record/);
    assert.match(ctx, /\(you, another session\): Same account via Hermes/);
    assert.match(ctx, /\(you, another session\): Unattributed same-account write/);
    assert.match(ctx, /#6 \[todo\]: Teammate change/);
    assert.match(ctx, /#7 \[todo\]: Never trust the label without actor=self/);

    // Legacy shape (no session_id key) on the same server keeps the written-id heuristic.
    runHook('reqall-track', { session_id: 'k9', tool_name: 'mcp__Reqall__upsert_record', tool_input: { id: 8 }, tool_response: { ok: true, data: { record: { id: 8, kind: 'todo', title: 'Mine too' } } } }, env);
    events = [ev('record.updated', 8, { actor: 'self', title: 'Legacy own write' }), ev('record.updated', 9, { actor: 'self', title: 'Legacy other session' })];
    const legacy = await runHookAsync('user-prompt-submit', { session_id: 'k9', prompt: 'thanks, continue' }, env);
    const lctx = legacy.hookSpecificOutput.additionalContext;
    assert.doesNotMatch(lctx, /Legacy own write/);
    assert.match(lctx, /#9 \[todo\] \(you, another session\): Legacy other session/);
  } finally {
    server.close();
  }
});

function trackWork(session, id, title, env, agent = {}) {
  runHook(
    'reqall-track',
    {
      hook_event_name: 'PostToolUse',
      session_id: session,
      ...agent,
      tool_name: 'mcp__plugin_reqall_reqall__upsert_record',
      tool_input: { project_id: 1, kind: 'work', title },
      tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data: { action: 'created', record: { id, kind: 'work', title } } }) }],
    },
    env,
  );
}

const W_ENV = () => ({ CLAUDE_PLUGIN_DATA: dataDir(), REQALL_DOC_INTERVAL_MIN: '0', REQALL_PERSIST_INTERVAL_MIN: '0' });
const DOC = { agent_type: 'reqall:reqall-documenter', agent_id: 'doc-1' };
const edit = (session, env, file = '/a.ts') => runHook('post-tool', { session_id: session, tool_name: 'Write', tool_input: { file_path: file } }, env);
const stopOf = (session, env) => runHook('stop', { session_id: session, stop_hook_active: false }, env);

test('stop still blocks when edits followed the documenter launch, and names its record', () => {
  const env = W_ENV();
  edit('w1', env);
  runHook('subagent-start', { session_id: 'w1', ...DOC }, env);
  edit('w1', env, '/later.ts');
  trackWork('w1', 901, 'WORK: documenter wrote this', env, DOC);
  runHook('subagent-stop', { session_id: 'w1', ...DOC, last_assistant_message: 'Documented: #901 work "WORK: documenter wrote this" (created)' }, env);
  const stop = stopOf('w1', env);
  assert.equal(stop.decision, 'block', 'the documenter summarized the session as it was at launch');
  assert.match(stop.reason, /Records this session already wrote: #901 work/);
});

test('stop is silent once a documenter launched after the last edit has written', () => {
  const env = W_ENV();
  edit('w4', env);
  runHook('subagent-start', { session_id: 'w4', ...DOC }, env);
  assert.equal(stopOf('w4', env), null, 'persisting is in progress: do not ask the main agent to repeat it');
  trackWork('w4', 904, 'WORK: covered', env, DOC);
  assert.equal(runHook('subagent-stop', { session_id: 'w4', ...DOC, last_assistant_message: 'Documented: #904' }, env), null);
  assert.equal(stopOf('w4', env), null, 'covered');
  assert.equal(readdirSync(env.CLAUDE_PLUGIN_DATA).some((f) => f.startsWith('marker-activity-')), false, 'marker cleared');
  // The skip starts the cooldown, so an idle block cannot follow immediately (record 12048).
  assert.equal(stopOf('w4', { ...env, REQALL_IDLE_PERSIST_INTERVAL_MIN: '120' }), null);
  edit('w4', env, '/next.ts');
  assert.equal(stopOf('w4', env).decision, 'block', 'new activity is owed again');
});

test('a documenter that finishes without writing leaves the work owed, unless it judged it trivial', () => {
  const env = W_ENV();
  edit('w5', env);
  runHook('subagent-start', { session_id: 'w5', ...DOC }, env);
  runHook('subagent-stop', { session_id: 'w5', ...DOC, last_assistant_message: 'The Reqall server was unreachable.' }, env);
  assert.equal(stopOf('w5', env).decision, 'block');

  edit('w6', env);
  runHook('subagent-start', { session_id: 'w6', ...DOC }, env);
  runHook('subagent-stop', { session_id: 'w6', ...DOC, last_assistant_message: 'Nothing to document.' }, env);
  assert.equal(stopOf('w6', env), null);
});

test('a documenter that saved one record and then failed does not cover the session', () => {
  const env = W_ENV();
  edit('w15', env);
  runHook('subagent-start', { session_id: 'w15', ...DOC }, env);
  trackWork('w15', 915, 'WORK: first of two items', env, DOC);
  assert.equal(stopOf('w15', env), null, 'still running: wait for it');
  runHook('subagent-stop', { session_id: 'w15', ...DOC, last_assistant_message: 'Reached the turn limit before saving the second item.' }, env);
  assert.equal(stopOf('w15', env).decision, 'block');
});

test('a documenter report that ends on anything but its verdict line is not a clean finish', () => {
  const env = W_ENV();
  edit('w18', env);
  runHook('subagent-start', { session_id: 'w18', ...DOC }, env);
  trackWork('w18', 918, 'WORK: first item', env, DOC);
  runHook('subagent-stop', { session_id: 'w18', ...DOC, last_assistant_message: 'Documented: #918 work "WORK: first item" (created)\nIncomplete: the second item failed to save.' }, env);
  assert.equal(stopOf('w18', env).decision, 'block');

  edit('w19', env);
  runHook('subagent-start', { session_id: 'w19', ...DOC }, env);
  trackWork('w19', 919, 'WORK: a', env, DOC);
  trackWork('w19', 920, 'WORK: b', env, DOC);
  runHook('subagent-stop', { session_id: 'w19', ...DOC, last_assistant_message: 'One link could not be repaired: #919 -> #7.\nDocumented: #919 work "WORK: a" (created)\nDocumented: #920 work "WORK: b" (created)' }, env);
  assert.equal(stopOf('w19', env), null);
});

test('an identified write with no submission time on file is credited with nothing', () => {
  const env = W_ENV();
  edit('w20', env);
  runHook('reqall-track', { session_id: 'w20', hook_event_name: 'PostToolUse', tool_use_id: 'toolu_lost', tool_name: 'mcp__plugin_reqall_reqall__upsert_record', tool_input: { project_id: 1, kind: 'work', title: 'WORK: x' }, tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data: { action: 'created', record: { id: 921, kind: 'work', title: 'WORK: x' } } }) }] }, env);
  assert.equal(stopOf('w20', env).decision, 'block');
});

test('an MCP error or a response without the record does not count as a save', () => {
  const env = W_ENV();
  const call = (session, tool_response) =>
    runHook('reqall-track', { session_id: session, hook_event_name: 'PostToolUse', tool_name: 'mcp__plugin_reqall_reqall__upsert_record', tool_input: { project_id: 1, kind: 'work', title: 'WORK: x' }, tool_response }, env);
  edit('w21', env);
  call('w21', { isError: true, content: [{ type: 'text', text: 'Database unavailable' }] });
  assert.equal(stopOf('w21', env).decision, 'block');
  assert.doesNotMatch(stopOf('w21', env).reason, /Records this session already wrote/);
  edit('w22', env);
  call('w22', [{ type: 'text', text: 'accepted' }]);
  assert.equal(stopOf('w22', env).decision, 'block');
});

test('a main-agent write is credited from when it was submitted, not when it returned', () => {
  const env = W_ENV();
  const call = { session_id: 'w16', tool_name: 'mcp__plugin_reqall_reqall__upsert_record', tool_use_id: 'toolu_1', tool_input: { project_id: 1, kind: 'work', title: 'WORK: earlier item' } };
  edit('w16', env);
  assert.equal(runHook('reqall-track', { ...call, hook_event_name: 'PreToolUse' }, env), null);
  edit('w16', env, '/same-batch.ts');
  runHook('reqall-track', { ...call, hook_event_name: 'PostToolUse', tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data: { action: 'created', record: { id: 916, kind: 'work', title: 'WORK: earlier item' } } }) }] }, env);
  assert.equal(stopOf('w16', env).decision, 'block', 'the edit made alongside the write is not in the record');
  const state = JSON.parse(readFileSync(join(env.CLAUDE_PLUGIN_DATA, 'state-w16'), 'utf8'));
  assert.deepEqual(state.write_started, {}, 'submission time is dropped once used');
});

test('a stale state lock left by a dead hook is reclaimed', () => {
  const env = W_ENV();
  mkdirSync(env.CLAUDE_PLUGIN_DATA, { recursive: true });
  const lock = join(env.CLAUDE_PLUGIN_DATA, 'lock-w17');
  writeFileSync(lock, 'dead-owner');
  utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const t0 = Date.now();
  trackWork('w17', 917, 'WORK: after a crash', env);
  assert.ok(Date.now() - t0 < 1500, 'did not wait out the full lock timeout');
  assert.deepEqual(JSON.parse(readFileSync(join(env.CLAUDE_PLUGIN_DATA, 'state-w17'), 'utf8')).written_ids, [917]);
  assert.deepEqual(readdirSync(env.CLAUDE_PLUGIN_DATA).filter((f) => f.startsWith('lock-') || f.startsWith('reclaim-')), []);
});

test('only the documenter\'s exact closing line counts as "nothing to document"', () => {
  const env = W_ENV();
  edit('w11', env);
  runHook('subagent-start', { session_id: 'w11', ...DOC }, env);
  runHook('subagent-stop', { session_id: 'w11', ...DOC, last_assistant_message: 'I cannot say "Nothing to document."; the server failed before I could persist.' }, env);
  assert.equal(stopOf('w11', env).decision, 'block');

  edit('w12', env);
  runHook('subagent-start', { session_id: 'w12', ...DOC }, env);
  runHook('subagent-stop', { session_id: 'w12', ...DOC, last_assistant_message: 'Formatting only.\n\nNothing to document.\n' }, env);
  assert.equal(stopOf('w12', env), null);
});

test('an intent-only turn that is fully linked is retired, so a later rewrite of the spec is owed again', () => {
  const env = W_ENV();
  const spec = (title) =>
    runHook(
      'reqall-track',
      {
        session_id: 'w13',
        tool_name: 'mcp__plugin_reqall_reqall__upsert_record',
        tool_input: { id: 4701, kind: 'spec', title },
        tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data: { action: 'updated', record: { id: 4701, kind: 'spec', title } } }) }],
      },
      env,
    );
  spec('SPEC: first scope');
  runHook(
    'reqall-track',
    {
      session_id: 'w13',
      tool_name: 'mcp__plugin_reqall_reqall__upsert_record',
      tool_input: { kind: 'work', title: 'WORK: did it', links: [{ target_id: 4701, relationship: 'implements' }] },
      tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data: { action: 'created', record: { id: 913, kind: 'work', title: 'WORK: did it' }, links: [{ target_id: 4701, relationship: 'implements', action: 'created' }] } }) }],
    },
    env,
  );
  assert.equal(stopOf('w13', env), null, 'linked: nothing owed');
  spec('SPEC: second scope');
  const stop = stopOf('w13', env);
  assert.equal(stop.decision, 'block', 'the earlier link does not cover the rewritten spec');
  assert.match(stop.reason, /#4701 spec "SPEC: second scope"/);
});

test('concurrent hooks do not overwrite each other\'s session state', async () => {
  const env = W_ENV();
  const ids = Array.from({ length: 40 }, (_, i) => 2000 + i);
  await Promise.all(
    ids.map((id) =>
      runHookAsync(
        'reqall-track',
        {
          session_id: 'w14',
          tool_name: 'mcp__plugin_reqall_reqall__upsert_record',
          tool_input: { project_id: 1, kind: 'work', title: `WORK: ${id}` },
          tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data: { action: 'created', record: { id, kind: 'work', title: `WORK: ${id}` } } }) }],
        },
        env,
      ),
    ),
  );
  const state = JSON.parse(readFileSync(join(env.CLAUDE_PLUGIN_DATA, 'state-w14'), 'utf8'));
  assert.deepEqual([...state.written_ids].sort(), ids);
  assert.equal(readdirSync(env.CLAUDE_PLUGIN_DATA).some((f) => f.startsWith('lock-') || f.endsWith('.tmp')), false, 'no lock or temp file left behind');
});

test('a main-agent outcome write after the last edit covers it; other subagents and unseen documenters do not', () => {
  const env = W_ENV();
  edit('w7', env);
  trackWork('w7', 907, 'WORK: persisted by the main agent', env);
  assert.equal(stopOf('w7', env), null);

  edit('w8', env);
  trackWork('w8', 908, 'WORK: from some other subagent', env, { agent_type: 'general-purpose', agent_id: 'gp-1' });
  assert.equal(stopOf('w8', env).decision, 'block');

  edit('w9', env);
  trackWork('w9', 909, 'WORK: documenter whose launch was never seen', env, DOC);
  assert.equal(stopOf('w9', env).decision, 'block');
});

test('written intent still blocks when the activity itself is covered', () => {
  const env = W_ENV();
  runHook(
    'reqall-track',
    {
      session_id: 'w10',
      tool_name: 'mcp__plugin_reqall_reqall__upsert_record',
      tool_input: { project_id: 1, kind: 'spec', title: 'SPEC: owed' },
      tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data: { action: 'created', record: { id: 4700, kind: 'spec', title: 'SPEC: owed' } } }) }],
    },
    env,
  );
  edit('w10', env);
  trackWork('w10', 910, 'WORK: unlinked', env);
  const stop = stopOf('w10', env);
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /#4700 spec/);
});

test('hooks.json registers SubagentStart for the documenter under its plugin-scoped name', () => {
  const hooks = JSON.parse(readFileSync(join(root, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const entry = hooks.SubagentStart[0];
  assert.ok(new RegExp(entry.matcher).test('reqall:reqall-documenter'));
  assert.match(entry.hooks[0].command, /subagent-start\.js/);
  // The tracker stamps coverage with its own run time, so it must finish before the next tool call starts.
  const tracker = hooks.PostToolUse.find((e) => /reqall-track/.test(e.hooks[0].command));
  assert.notEqual(tracker.hooks[0].async, true);
  const pre = hooks.PreToolUse.find((e) => /reqall-track/.test(e.hooks[0].command));
  assert.ok(new RegExp(pre.matcher).test('mcp__plugin_reqall_reqall__upsert_record'));
  assert.notEqual(pre.hooks[0].async, true);
});

test('stop names the records already written when later activity needs persisting', async () => {
  const env = { CLAUDE_PLUGIN_DATA: dataDir(), REQALL_DOC_INTERVAL_MIN: '0', REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  trackWork('w2', 902, 'WORK: first "pass"', env);
  await new Promise((r) => setTimeout(r, 20));
  runHook('post-tool', { session_id: 'w2', tool_name: 'Write', tool_input: { file_path: '/b.ts' } }, env);
  const stop = runHook('stop', { session_id: 'w2', stop_hook_active: false }, env);
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /Records this session already wrote: #902 work "WORK: first 'pass'"/);
  assert.match(stop.reason, /update it by id/);
});

test('a refused look-alike is not counted as a write', () => {
  const env = { CLAUDE_PLUGIN_DATA: dataDir(), REQALL_DOC_INTERVAL_MIN: '0', REQALL_PERSIST_INTERVAL_MIN: '0', REQALL_IDLE_PERSIST_INTERVAL_MIN: '0' };
  runHook('post-tool', { session_id: 'w3', tool_name: 'Write', tool_input: { file_path: '/c.ts' } }, env);
  runHook(
    'reqall-track',
    {
      hook_event_name: 'PostToolUse',
      session_id: 'w3',
      tool_name: 'mcp__plugin_reqall_reqall__upsert_record',
      tool_input: { project_id: 1, kind: 'work', title: 'WORK: look-alike' },
      tool_response: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'duplicate_candidate', message: 'Not saved', candidates: [{ id: 77, title: 'WORK: other' }] } }) }],
    },
    env,
  );
  const stop = runHook('stop', { session_id: 'w3', stop_hook_active: false }, env);
  assert.equal(stop.decision, 'block', 'nothing was saved, so persisting is still owed');
  assert.doesNotMatch(stop.reason, /Records this session already wrote/);
});

test('newer tool arguments are documented and gated on the tool schema', () => {
  const read = (f) => readFileSync(join(root, f), 'utf-8').replace(/\s+/g, ' ');
  const skill = (n) => read(join('skills', n, 'SKILL.md'));
  const searchers = [...['context', 'intend', 'document', 'persist', 'check', 'triage'].map(skill), read(join('agents', 'reqall-documenter.md'))];
  for (const text of searchers) {
    assert.match(text, /schema lists them \(older servers do not\), pass `include_body: true` with a `max_body_chars` budget/);
    assert.match(text, /`body_truncated: true` or no `body`/);
  }
  assert.match(skill('context'), /`status` \(for example `status: "open"`\)/);
  for (const n of ['context', 'intend']) {
    assert.match(skill(n), /`direction: "semantic"` when the tool schema lists it/, n);
  }
  for (const text of [...['intend', 'document', 'persist', 'triage'].map(skill), read(join('agents', 'reqall-documenter.md'))]) {
    assert.match(text, /[Ww]hen the tool schema lists `project_name`, pass the exact project name with it/);
    assert.match(text, /only checks the record's current project/);
  }
  assert.match(skill('check'), /as `project_name` when the tool schema lists it/);
  // The read that registers an existing spec with the intent tracker stays.
  assert.match(skill('intend'), /required, even if step 2 already showed enough/);
});

test('a dream record write stays in written_ids but does not cover prior code edits or enter outcomes', () => {
  const env = W_ENV();
  edit('w-dream', env);
  runHook(
    'reqall-track',
    {
      hook_event_name: 'PostToolUse',
      session_id: 'w-dream',
      tool_name: 'mcp__plugin_reqall_reqall__upsert_record',
      tool_input: { project_id: 1, kind: 'dream', title: 'DREAM: simplify cache' },
      tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data: { action: 'created', record: { id: 991, kind: 'dream', title: 'DREAM: simplify cache' } } }) }],
    },
    env,
  );
  const state = JSON.parse(readFileSync(join(env.CLAUDE_PLUGIN_DATA, 'state-w-dream'), 'utf8'));
  assert.deepEqual(state.written_ids, [991]);
  assert.equal(state.outcomes, undefined);
  assert.equal(state.covered_until, undefined);
  const stop = stopOf('w-dream', env);
  assert.equal(stop.decision, 'block', 'dream writes must not mask unsaved code edits');
  assert.doesNotMatch(stop.reason, /Records this session already wrote/);
});

test('dream skill and sleep dream review policy meet contract', () => {
  const dream = readFileSync(join(root, 'skills', 'dream', 'SKILL.md'), 'utf-8');
  assert.match(dream, /disable-model-invocation:\s*true/);
  for (const prefix of ['mcp__plugin_reqall_reqall__', 'mcp__Reqall__']) {
    for (const tool of ['dream_sample', 'get_record', 'list_links', 'upsert_record', 'upsert_link']) {
      assert.match(dream, new RegExp(`-\\s+${prefix}${tool}\\b`), `missing ${prefix}${tool}`);
    }
  }
  assert.match(dream, /body_truncated: true/);
  assert.match(dream, /duplicate_candidate/);
  assert.match(dream, /project\.can_write/);
  assert.match(dream, /relationship: "related"/);
  assert.match(dream, /older: say so and stop/);

  const sleep = readFileSync(join(root, 'skills', 'sleep', 'SKILL.md'), 'utf-8');
  assert.match(sleep, /## DREAM review policy/);
  assert.match(sleep, /\bkeep_dream\b/);
  assert.match(sleep, /\bdream_review\b/);
  assert.match(sleep, /Never promote a dream to `spec`[\s\S]*or `arch` without explicit user confirmation/);
});

/* ---- intent tools: remember and reconcile ---- */

const PLUGIN = 'mcp__plugin_reqall_reqall__';
const track = (session, tool, toolInput, data, env, extra = {}) =>
  runHook(
    'reqall-track',
    {
      hook_event_name: 'PostToolUse',
      session_id: session,
      tool_name: `${PLUGIN}${tool}`,
      tool_input: toolInput,
      tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, data }) }],
      ...extra,
    },
    env,
  );
const stateOf = (session, env) => JSON.parse(readFileSync(join(env.CLAUDE_PLUGIN_DATA, `state-${session}`), 'utf8'));
const saved = (id, kind, links) => ({ action: 'created', record: { id, kind, title: `${kind} ${id}` }, secret_scan_flagged: false, ...(links ? { links } : {}) });
/** An inline link result as the server returns it: relationship and direction as stored, plus the link row. */
const inline = (self, target, relationship, direction = 'outgoing', table = 'records') => ({
  target_id: target,
  target_table: table,
  relationship,
  direction,
  action: 'created',
  link: direction === 'outgoing'
    ? { id: 1, source_id: self, source_table: 'records', target_id: target, target_table: table, relationship }
    : { id: 1, source_id: target, source_table: table, target_id: self, target_table: 'records', relationship },
});
const applied = (source, target, relationship, extra = {}) => ({
  source_id: source, source_table: 'records', target_id: target, target_table: 'records', relationship, action: 'created', ...extra,
});
const audit = (links, statuses) => ({
  project: { id: 7, name: 'TestProj' },
  ...(links ? { links_applied: links } : {}),
  ...(statuses ? { status_updates_applied: statuses } : {}),
  rules: [], limit: 20, offset: 0,
});

test('hooks.json sends remember and reconcile to the tracker under both namespaces', () => {
  const hooks = JSON.parse(readFileSync(join(root, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const matcher = (event) => new RegExp(`^(?:${hooks[event].find((e) => /reqall-track/.test(e.hooks[0].command)).matcher})$`);
  for (const ns of [PLUGIN, 'mcp__Reqall__']) {
    for (const op of ['remember', 'upsert_record']) assert.match(`${ns}${op}`, matcher('PreToolUse'));
    for (const op of ['remember', 'reconcile', 'upsert_record', 'get_record', 'upsert_link', 'upsert_project', 'subscribe_project', 'poll_subscriptions']) {
      assert.match(`${ns}${op}`, matcher('PostToolUse'));
    }
    for (const op of ['recall', 'unfinished', 'implications']) assert.doesNotMatch(`${ns}${op}`, matcher('PostToolUse'), 'reads need no bookkeeping');
  }
});

test('remember is tracked like upsert_record: intent, coverage from submission, and inline links', () => {
  const env = W_ENV();
  track('r1', 'remember', { kind: 'spec' }, saved(501, 'spec'), env);
  edit('r1', env);
  assert.match(stopOf('r1', env).reason, /Intent records written this session: #501 spec/);

  const call = { session_id: 'r1', tool_name: `${PLUGIN}remember`, tool_use_id: 'tu-1' };
  runHook('reqall-track', { ...call, hook_event_name: 'PreToolUse' }, env);
  const submitted = stateOf('r1', env).write_started['tu-1'];
  assert.equal(typeof submitted, 'number');
  // Kind omitted: the server classified it, and only the response says so.
  track('r1', 'remember', { title: 'work 502' }, saved(502, 'work', [inline(502, 501, 'implements')]), env, { tool_use_id: 'tu-1' });
  const st = stateOf('r1', env);
  assert.deepEqual(st.written_ids, [501, 502]);
  assert.deepEqual(st.outcomes, [{ id: 502, kind: 'work', title: 'work 502' }]);
  assert.equal(st.covered_until, submitted);
  assert.deepEqual(st.reconciled, [501]);
  assert.equal(stopOf('r1', env), null, 'saved and linked: nothing is owed');
});

test('a refused remember look-alike is not a save', () => {
  const env = W_ENV();
  edit('r2', env);
  runHook('reqall-track', {
    hook_event_name: 'PostToolUse', session_id: 'r2', tool_name: `${PLUGIN}remember`, tool_input: { kind: 'work', title: 'W' },
    tool_response: { ok: false, error: { code: 'duplicate_candidate', candidates: [{ id: 77, title: 'W' }] } },
  }, env);
  assert.equal(stopOf('r2', env).decision, 'block');
});

test('reconcile covers an intent through the links it applied, never through a status or a failed link', () => {
  const env = W_ENV();
  const setup = (s) => {
    track(s, 'remember', {}, saved(501, 'spec'), env);
    edit(s, env);
    track(s, 'remember', {}, saved(502, 'work'), env);
    assert.equal(stopOf(s, env).decision, 'block', 'the work is saved but not linked');
  };
  setup('c1');
  track('c1', 'reconcile', {}, audit([applied(502, 501, 'implements')]), env);
  assert.equal(stopOf('c1', env), null);

  setup('c2');
  track('c2', 'reconcile', {}, audit([applied(502, 501, 'blocks', { action: 'existing' })]), env);
  assert.equal(stopOf('c2', env), null, 'an open gap linked by blocks counts, new or not');

  for (const [name, data] of Object.entries({
    status: audit(undefined, [{ id: 501, status: 'resolved', previous_status: 'open', action: 'updated' }]),
    audit: audit(),
    closedgap: audit([applied(503, 501, 'blocks')], [{ id: 503, status: 'resolved', previous_status: 'open', action: 'updated' }]),
    failed: audit([applied(502, 501, 'implements', { action: 'error', error: 'denied' })]),
    related: audit([applied(502, 501, 'related')]),
    reversed: audit([applied(501, 502, 'implements')]),
    project: audit([applied(502, 501, 'implements', { target_table: 'projects' })]),
  })) {
    setup(`c3-${name}`);
    track(`c3-${name}`, 'reconcile', {}, data, env);
    assert.deepEqual(stateOf(`c3-${name}`, env).reconciled ?? [], [], name);
    assert.equal(stopOf(`c3-${name}`, env).decision, 'block', name);
  }
});

test('inline links are read in their stored direction', () => {
  const env = W_ENV();
  // "spec 501 is implemented_by work 502", saved on the spec itself.
  track('d1', 'remember', {}, saved(502, 'work'), env);
  track('d1', 'remember', {}, saved(501, 'spec', [inline(501, 502, 'implements', 'incoming')]), env);
  assert.deepEqual(stateOf('d1', env).reconciled, [501], 'the spec is covered by its own save');

  // "work 502 is implemented_by spec 501" says nothing about the spec being done.
  track('d2', 'remember', {}, saved(501, 'spec'), env);
  track('d2', 'remember', {}, saved(502, 'work', [inline(502, 501, 'implements', 'incoming')]), env);
  assert.equal(stateOf('d2', env).reconciled, undefined);

  // A project whose id collides with the intent's is not the intent.
  track('d3', 'remember', {}, saved(501, 'spec'), env);
  track('d3', 'remember', {}, saved(502, 'work', [inline(502, 501, 'implements', 'outgoing', 'projects')]), env);
  assert.equal(stateOf('d3', env).reconciled, undefined);

  // A spec that implements an arch decision is still intent, not an outcome.
  track('d4', 'remember', {}, saved(601, 'arch'), env);
  track('d4', 'remember', {}, saved(602, 'spec', [inline(602, 601, 'implements')]), env);
  assert.deepEqual(stateOf('d4', env).reconciled, []);
});

test('what a link settles follows the record it comes from, and is judged again when that record changes', () => {
  const env = W_ENV();
  const rec = (id, kind, status, links) => ({ ...saved(id, kind, links), record: { id, kind, status, title: `${kind} ${id}` } });
  const settled = (s) => stateOf(s, env).reconciled ?? [];
  const spec = (s) => track(s, 'remember', {}, rec(501, 'spec', 'open'), env);

  spec('s1');
  track('s1', 'remember', {}, rec(502, 'work', 'active', [inline(502, 501, 'implements')]), env);
  assert.deepEqual(settled('s1'), [], 'work in progress leaves the rest owed');
  track('s1', 'remember', { id: 502, status: 'resolved' }, rec(502, 'work', 'resolved'), env);
  assert.deepEqual(settled('s1'), [501], 'finishing it settles the intent without sending the link again');

  spec('s2');
  track('s2', 'remember', {}, rec(503, 'todo', 'open', [inline(503, 501, 'blocks')]), env);
  assert.deepEqual(settled('s2'), [501], 'an open gap task accounts for the intent');
  track('s2', 'reconcile', {}, audit(undefined, [{ id: 503, status: 'resolved', previous_status: 'open', action: 'updated' }]), env);
  assert.deepEqual(settled('s2'), [], 'closing the gap without linking the work makes it owed again');
  track('s2', 'reconcile', {}, audit([applied(503, 501, 'implements')]), env);
  assert.deepEqual(settled('s2'), [501]);

  // Reading a decision first must not change what its link is worth.
  for (const [status, want] of [['resolved', [501]], ['open', []]]) {
    const s = `s3-${status}`;
    spec(s);
    track(s, 'get_record', { id: 601 }, { record: { id: 601, kind: 'arch', status, title: 'ARCH: x' } }, env);
    track(s, 'reconcile', {}, audit([applied(601, 501, 'implements')]), env);
    assert.deepEqual(settled(s), want, `arch ${status}`);
  }
});

test('a link from unfinished work stays judged as such across Stop cycles and a long session', () => {
  const env = W_ENV();
  const rec = (id, kind, status, links) => ({ ...saved(id, kind, links), record: { id, kind, status, title: `${kind} ${id}` } });
  track('k1', 'remember', {}, rec(501, 'spec', 'open'), env);
  track('k1', 'remember', {}, rec(5, 'work', 'active', [inline(5, 501, 'implements')]), env);
  assert.equal(stopOf('k1', env).decision, 'block');
  const verify = () => runHook('stop', { session_id: 'k1', stop_hook_active: true }, env);
  assert.match(verify().reason, /A work record still active is progress, not an outcome/);
  assert.equal(verify(), null, 'the turn ends with the intent still owed');

  // Many other records seen since: the linked one must not be forgotten.
  const file = join(env.CLAUDE_PLUGIN_DATA, 'state-k1');
  const st = JSON.parse(readFileSync(file, 'utf8'));
  for (let id = 1000; id < 1250; id++) st.seen[id] = { kind: 'info', status: 'active' };
  writeFileSync(file, JSON.stringify(st));
  track('k1', 'get_record', { id: 2000 }, { record: { id: 2000, kind: 'info', status: 'active', title: 'x' } }, env);
  assert.deepEqual(stateOf('k1', env).seen[5], { kind: 'work', status: 'active' });
  assert.ok(Object.keys(stateOf('k1', env).seen).length <= 201);
  assert.deepEqual(stateOf('k1', env).reconciled ?? [], []);

  // Finishing the work later settles the intent without repeating the link.
  track('k1', 'remember', { id: 5, status: 'resolved' }, rec(5, 'work', 'resolved'), env);
  assert.equal(stopOf('k1', env), null);
});

test('results are read from the envelope only: a summary line is skipped and a record body is data', () => {
  const env = W_ENV();
  const send = (session, tool, tool_response) =>
    runHook('reqall-track', { hook_event_name: 'PostToolUse', session_id: session, tool_name: `${PLUGIN}${tool}`, tool_input: {}, tool_response }, env);
  // The server's text block: one summary line, then the JSON.
  const text = (line, data) => [{ type: 'text', text: `${line}\n${JSON.stringify({ ok: true, data })}` }];
  send('e1', 'remember', text('Created [spec] #501 {odd} title', saved(501, 'spec')));
  send('e1', 'remember', { content: text('Created [work] #502', saved(502, 'work')) });
  send('e1', 'reconcile', text('Links: 1 created.', audit([applied(502, 501, 'implements')])));
  assert.deepEqual(stateOf('e1', env).written_ids, [501, 502]);
  assert.deepEqual(stateOf('e1', env).reconciled, [501]);

  // A read's summary opens with a bracket of its own.
  send('e3', 'get_record', text('[arch] #601 ARCH: x (status: open)', { record: { id: 601, kind: 'arch', status: 'open', title: 'ARCH: x' } }));
  assert.deepEqual(stateOf('e3', env).seen, { 601: { kind: 'arch', status: 'open' } });

  const body = JSON.stringify({ target_id: 501, relationship: 'implements', record: { id: 999, kind: 'spec' } });
  const work = saved(502, 'work');
  work.record.body = body;
  send('e2', 'remember', text('Created', saved(501, 'spec')));
  send('e2', 'remember', { structuredContent: { ok: true, data: work } });
  assert.deepEqual(stateOf('e2', env).written_ids, [501, 502], 'JSON quoted in a body is not a record');
  assert.equal(stateOf('e2', env).reconciled, undefined, 'nor a link');
});

test('updates never send project_id, which would move a record found in another project', () => {
  const flat = (f) => readFileSync(join(root, f), 'utf-8').replace(/\s+/g, ' ');
  for (const n of ['intend', 'document', 'persist', 'triage']) assert.match(flat(`skills/${n}/SKILL.md`), /\*\*no\*\* `project_id`/, n);
  assert.match(flat('agents/reqall-documenter.md'), /On an update never send `project_id`/);
  for (const f of ['skills/document/SKILL.md', 'skills/persist/SKILL.md', 'agents/reqall-documenter.md']) assert.match(flat(f), /`project_only: true`/, f);
});

test('skills and agent prefer the intent tools, pre-approve them, and name the fallback', () => {
  const uses = {
    'skills/context/SKILL.md': ['recall', 'unfinished', 'implications', 'remember'],
    'skills/intend/SKILL.md': ['recall', 'implications', 'remember', 'reconcile'],
    'skills/document/SKILL.md': ['recall', 'remember', 'reconcile'],
    'skills/persist/SKILL.md': ['recall', 'remember', 'reconcile'],
    'skills/check/SKILL.md': ['remember', 'reconcile'],
    'skills/review/SKILL.md': ['unfinished', 'implications', 'remember', 'reconcile'],
    'skills/triage/SKILL.md': ['recall', 'remember', 'reconcile'],
    'skills/dream/SKILL.md': ['remember'],
    'agents/reqall-documenter.md': ['recall', 'remember', 'reconcile'],
  };
  const fallback = { recall: 'search', unfinished: 'list_records', implications: 'impact', remember: 'upsert_record', reconcile: 'upsert_link' };
  for (const [file, tools] of Object.entries(uses)) {
    const text = readFileSync(join(root, file), 'utf-8');
    const [, frontmatter, ...rest] = text.split('---');
    const body = rest.join('---');
    assert.match(body, /older server/, file);
    // Every reqall tool the text calls is pre-approved under both namespaces.
    const called = new Set([...body.matchAll(/`reqall:([a-z]+(?:_[a-z]+)*)`/g)].map((m) => m[1]));
    for (const skill of readdirSync(join(root, 'skills'))) called.delete(skill);
    // Left out of allowed-tools on purpose: deleting a record always prompts.
    called.delete('delete_record');
    for (const tool of tools) assert.ok(called.has(tool), `${file} calls ${tool}`);
    for (const tool of called) {
      for (const ns of [PLUGIN, 'mcp__Reqall__']) assert.ok(frontmatter.includes(`  - ${ns}${tool}\n`), `${file}: ${ns}${tool}`);
    }
    if (file.includes('review')) continue; // reads record by record; implications has no substitute there
    for (const tool of tools) assert.ok(called.has(fallback[tool]), `${file} names ${fallback[tool]} for ${tool}`);
  }
});

test('hook messages name the intent tools and what to do when memory is unreachable', () => {
  const env = { CLAUDE_PLUGIN_DATA: dataDir() };
  const ctx = runHook('session-start', { session_id: 'm1', cwd: root }, env).hookSpecificOutput.additionalContext;
  assert.match(ctx, /schema lists a session_id argument \(remember, reconcile, upsert_record, upsert_link,/);
  assert.match(ctx, /tell the user that memory was not used/);
});

test('manifest, package.json and lockfile versions agree', () => {
  const read = (f) => JSON.parse(readFileSync(join(root, f), 'utf-8'));
  const { version } = read('package.json');
  assert.equal(read('.claude-plugin/plugin.json').version, version);
  assert.equal(read('package-lock.json').version, version);
  assert.equal(read('package-lock.json').packages[''].version, version);
});

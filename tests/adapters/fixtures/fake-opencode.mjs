// Stand-in for the `opencode` CLI (1.19.6 shapes), used only by tests. Not OpenCode itself.
// Subcommands: `debug config`, `debug agent <name>`, `acp`.
// FAKE_OC_SCENARIO: write (default), command, decline-ends, hang, hang-silent, wait-permission, fail, reject, crash,
//   unsupported-request, mode-missing, loosen (debug agent output ignores the stricter rules)
// FAKE_OC_RULES (optional): JSON list of the user's effective rules for the default agent.
// FAKE_OC_VERSION (default 1.19.6), FAKE_OC_LOG (optional): one JSON line per message received over ACP.
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const scenario = process.env.FAKE_OC_SCENARIO ?? 'write';
const version = process.env.FAKE_OC_VERSION ?? '1.19.6';
const log = process.env.FAKE_OC_LOG;
const args = process.argv.slice(2);
const scratch = { permission: 'external_directory', pattern: '/home/fake/.local/share/opencode/tool-output/*', action: 'allow' };
const defaults = [
  { permission: '*', pattern: '*', action: 'allow' },
  { permission: 'doom_loop', pattern: '*', action: 'ask' },
  { permission: 'external_directory', pattern: '*', action: 'ask' },
  scratch,
  { permission: 'question', pattern: '*', action: 'deny' },
  { permission: 'read', pattern: '*', action: 'allow' },
  { permission: 'read', pattern: '*.env', action: 'ask' },
];
const baseline = process.env.FAKE_OC_RULES ? JSON.parse(process.env.FAKE_OC_RULES) : defaults;
const inline = process.env.OPENCODE_CONFIG_CONTENT ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) : null;
const coworkAgent = inline?.agent?.['agent-cowork'];

if (args[0] === '--version') { console.log(version); process.exit(0); }
if (args[0] === 'debug' && args[1] === 'config') {
  console.log(JSON.stringify({ $schema: 'https://opencode.ai/config.json', agent: {}, mode: {}, plugin: [], command: {} }));
  process.exit(0);
}
if (args[0] === 'debug' && args[1] === 'agent') {
  if (args[2] === 'build') { console.log(JSON.stringify({ name: 'build', permission: baseline })); process.exit(0); }
  if (args[2] === 'agent-cowork' && coworkAgent) {
    const added = [];
    for (const [permission, value] of Object.entries(coworkAgent.permission ?? {})) {
      if (typeof value === 'string') added.push({ permission, pattern: '*', action: value });
      else for (const [pattern, action] of Object.entries(value)) added.push({ permission, pattern, action });
    }
    const loosened = scenario === 'loosen' ? [{ permission: 'edit', pattern: '*', action: 'allow' }] : [];
    console.log(JSON.stringify({ name: 'agent-cowork', permission: [...baseline, ...added, ...loosened, scratch] }));
    process.exit(0);
  }
  console.error('agent not found'); process.exit(1);
}
if (args[0] !== 'acp') { console.error('unsupported fake command'); process.exit(2); }

const sessionId = 'ses_fake_0001';
let nextServerId = 500;
const waiting = new Map();
let promptId = null;
let cancelling = false;
let currentMode = 'build';
let currentModel = 'opencode/big-pickle';
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = body => send({ method: 'session/update', params: { sessionId, update: body } });
const ask = (method, params, onResult) => { const id = nextServerId++; waiting.set(id, onResult); send({ id, method, params }); };
const finish = (stopReason, extra = {}) => { if (promptId !== null) { send({ id: promptId, result: { stopReason, ...extra } }); promptId = null; } };
const configOptions = () => [
  { id: 'model', category: 'model', type: 'select', currentValue: currentModel, options: [{ value: 'opencode/big-pickle' }, { value: 'anthropic/test-model' }] },
  { id: 'mode', category: 'mode', type: 'select', currentValue: currentMode, options: [{ value: 'build' }, ...(coworkAgent ? [{ value: 'agent-cowork' }] : []), { value: 'plan' }] },
];
const permissionOptions = [
  { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
];

function runPrompt(cwd) {
  if (scenario === 'crash') { setTimeout(() => process.exit(3), 10); return; }
  if (scenario === 'fail') { send({ id: promptId, error: { code: -32603, message: 'Internal error: provider sign-in expired' } }); promptId = null; return; }
  if (scenario === 'hang-silent') return; // waits for session/cancel without any output
  if (scenario === 'hang') { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Thinking…' } }); return; }
  if (scenario === 'unsupported-request') {
    ask('fs/read_text_file', { sessionId, path: join(cwd, 'README.md') }, () => {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Nothing to do.' } });
      finish('end_turn');
    });
    return;
  }
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: "I'll " } });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'start now.' } });
  const isCommand = scenario === 'command';
  const target = join(cwd, 'hello.txt');
  const toolCall = isCommand
    ? { toolCallId: 'call_1', title: 'npm test', kind: 'execute', status: 'pending', rawInput: { command: 'npm test' } }
    : { toolCallId: 'call_1', title: 'Write hello.txt', kind: 'edit', status: 'pending', locations: [{ path: target }],
        content: [{ type: 'diff', path: target, oldText: null, newText: 'hello from opencode\n' }] };
  update({ sessionUpdate: 'tool_call', ...toolCall });
  ask('session/request_permission', { sessionId, toolCall, options: permissionOptions }, result => {
    const outcome = result?.outcome;
    if (outcome?.outcome === 'cancelled') { finish('cancelled'); return; }
    if (outcome?.optionId === 'once' || outcome?.optionId === 'always') {
      if (!isCommand) writeFileSync(target, 'hello from opencode\n');
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed' });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: isCommand ? 'Tests ran.' : 'Created hello.txt.' } });
      finish('end_turn', { usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 } });
      return;
    }
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'failed' });
    if (scenario === 'wait-permission') return; // the client is about to cancel
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Okay, I left the files alone.' } });
    finish('end_turn');
  });
}

const input = createInterface({ input: process.stdin });
input.on('close', () => process.exit(0));
input.on('line', line => {
  if (!line.trim()) return;
  if (log) appendFileSync(log, line + '\n');
  const message = JSON.parse(line);
  if (message.method === undefined && waiting.has(message.id)) {
    const callback = waiting.get(message.id); waiting.delete(message.id);
    if (cancelling) { if (waiting.size === 0) finish('cancelled'); return; }
    callback(message.result, message.error); return;
  }
  const { id, method, params } = message;
  switch (method) {
    case 'initialize':
      send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: 'opencode-login', name: 'Login with opencode' }], agentInfo: { name: 'OpenCode', version } } });
      return;
    case 'session/new':
      send({ id, result: { sessionId, configOptions: configOptions() } });
      return;
    case 'session/set_config_option':
      if (params.configId === 'mode' && scenario !== 'mode-missing' && configOptions()[1].options.some(option => option.value === params.value)) currentMode = params.value;
      if (params.configId === 'model') {
        if (!configOptions()[0].options.some(option => option.value === params.value)) { send({ id, error: { code: -32602, message: `Invalid params: model not found: ${params.value}` } }); return; }
        currentModel = params.value;
      }
      send({ id, result: { configOptions: configOptions() } });
      return;
    case 'session/prompt':
      if (scenario === 'reject') { send({ id, error: { code: -32602, message: 'Invalid params' } }); return; }
      promptId = id;
      runPrompt(process.cwd());
      return;
    case 'session/cancel':
      // Like OpenCode, end the prompt only after the client has answered every open permission request.
      cancelling = true;
      if (waiting.size === 0) finish('cancelled');
      return;
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: 'Method not found' } });
  }
});

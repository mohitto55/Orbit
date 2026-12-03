import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import path from 'path'
import { createHash, randomUUID } from 'crypto'
import type { TerminalKind } from './terminal'
import { messageRuntime } from './sessionMessages'
import { prepareQuotaCapture } from './agentQuotaCapture'

export interface CliLaunch {
  generation?: string
  launchSequence?: number
  kind: 'codex' | 'claude'
  cwd: string
  args: string[]
  home?: string
  sessionId?: string
  running: boolean
  runId?: string
}

/** 셸에서 직접 실행한 CLI도 실행 인자와 세션 식별 정보만 남긴다. */
const bridge = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const file = process.env.ORBIT_TERMINAL_STATE;
const generation = process.env.ORBIT_TERMINAL_GENERATION;
function read() {
  try { const state = JSON.parse(fs.readFileSync(file, 'utf8')); return state.generation === generation && !state.frozen ? state : null; }
  catch { return null; }
}
function save(state) {
  const pending = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(pending, JSON.stringify(state));
  fs.renameSync(pending, file);
}
function promptHash(text) {
  // capturePromptHash와 같아야 한다: 표식을 떼고 글자·숫자만 비교한다.
  return require('node:crypto').createHash('sha256').update(text.replace(/<!-- orbit-request:[\w-]+ -->\s*$/, '').normalize('NFC').replace(/[^\p{L}\p{N}]/gu, '')).digest('hex');
}
function matchesRequest(text, capture) {
  if (typeof text !== 'string') return false;
  // 요청 표식이 있으면 이번 요청의 것이어야 한다. 본문은 글자·숫자만 비교해 CLI의 공백·기호 변형은 허용하고,
  // 제목 생성처럼 우리 프롬프트를 감싼 다른 요청은 거부한다.
  const marker = /<!-- orbit-request:([\w-]+) -->\s*$/.exec(text);
  if (marker && marker[1] !== capture.requestId) return false;
  return promptHash(text) === capture.promptHash;
}
function matchesClaudeRequest(text, capture) {
  // Claude는 붙여넣은 탭을 공백 4칸으로 바꾼다. 원문과 그 변형만 허용한다.
  const matches = value => matchesRequest(value, capture) || (capture.claudePromptHash && matchesRequest(value, { ...capture, promptHash: capture.claudePromptHash }));
  if (matches(text)) return true;
  if (typeof text !== 'string') return false;
  // Claude의 긴 붙여넣기 포장만 벗긴다. 본문·요청 ID 검증과 원문 안의 태그는 유지한다.
  const pasted = /^\s*<pasted_content id="([\w-]+)">\r?\n([\s\S]*)\r?\n<\/pasted_content id="\1">\s*$/.exec(text);
  return !!pasted && matches(pasted[2]);
}
function captureRequest() {
  try {
    const capture = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'capture.json'), 'utf8'));
    return capture.generation === generation ? capture : null;
  } catch { return null; }
}
function mcpPhysicalPending() {
  try {
    const pending = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'mcp-physical-pending.json'), 'utf8'));
    return pending.generation === generation;
  } catch { return false; }
}
function complete(event) {
  const state = read();
  if (!state || !state.running) return;
  const dir = path.dirname(file);
  const codex = state.kind === 'codex';
  if (codex ? event.type !== 'agent-turn-complete' : event.hook_event_name !== 'Stop' || event.agent_id) return;
  const sessionId = codex ? event['thread-id'] : event.session_id;
  const capture = captureRequest();
  // New graph requests use request-scoped MCP receipts. Stop/notify lacks a
  // reliable request ID and can belong to a previous turn in the same CLI.
  if (capture?.protocol === 'mcp' || mcpPhysicalPending()) return;
  const expectedSession = capture?.sessionId || state.sessionId;
  // Codex는 숨은 제목 생성 스레드도 같은 notify로 agent-turn-complete를 보낸다 (openai/codex#43384).
  // 어느 스레드가 이 탭의 대화인지 모를 때는 notify를 믿지 않고, 세션 파일 판독(codexCapture)으로 받는다.
  if (codex && capture && !expectedSession && !capture.sessionPrefix) return;
  if (expectedSession && sessionId !== expectedSession) return;
  if (capture?.sessionPrefix && (typeof sessionId !== 'string' || !sessionId.startsWith(capture.sessionPrefix))) return;
  // 같은 notify를 물려받은 제목 생성·하위 에이전트·이전 요청의 응답은 수집하지 않는다.
  if (capture) {
    if (codex) {
      if (!Array.isArray(event['input-messages']) || !event['input-messages'].some(text => matchesRequest(text, capture))) return;
    } else if (!capture.submitted || sessionId !== capture.submitted) return;
  }
  if (!codex && require('./messages.cjs').hook(dir, event)) return;
  try {
    const output = event.last_assistant_message ?? event['last-assistant-message'];
    if (capture) {
      const target = path.join(dir, 'agent-output.json');
      const pending = target + '.' + process.pid + '.tmp';
      // 도구 호출로 턴을 끝내면 마지막 글이 비어 있을 수 있다. 작업은 끝났으므로 빈 응답으로 받는다.
      const result = typeof output !== 'string' ? { output: '' } : output.length <= 4 * 1024 * 1024
        ? { output } : { error: '최종 응답이 너무 커서 수집하지 못했습니다. CLI 출력을 확인하세요' };
      fs.writeFileSync(pending, JSON.stringify({ requestId: capture.requestId, ...result }));
      fs.renameSync(pending, target);
    }
  } catch {}
  fs.appendFileSync(path.join(dir, 'agent.done'), 'done\n');
}
// Claude가 도구 결과 뒤에 글 없이 멈추면 Stop 훅이 오지 않는다 (anthropics/claude-code#29881).
// 입력을 오래 기다린다는 알림(idle_prompt)이 오면 턴은 끝난 것이므로, 대화 기록의 마지막 답으로 완료한다.
function stalled(event) {
  const state = read();
  if (!state || !state.running || state.kind !== 'claude' || event.agent_id) return;
  if (event.notification_type && event.notification_type !== 'idle_prompt') return;
  const capture = captureRequest();
  if (capture?.protocol === 'mcp') return;
  if (!capture || !capture.submitted || event.session_id !== capture.submitted) return;
  const dir = path.dirname(file), target = path.join(dir, 'agent-output.json');
  try { if (JSON.parse(fs.readFileSync(target, 'utf8')).requestId === capture.requestId) return; } catch {}
  let output = '';
  try {
    // 이번 요청 표식이 있는 프롬프트 줄 뒤의 마지막 답만 쓴다. 표식을 못 찾으면 지난 턴의 답을 쓰지 않도록 마감하지 않는다.
    const lines = fs.readFileSync(event.transcript_path, 'utf8').trim().split('\n');
    let start = -1;
    // 표식은 last-prompt·api-request 기록 줄에도 남는다. 사용자 프롬프트(type: user) 줄만 시작점으로 삼는다.
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('orbit-request:' + capture.requestId)) continue;
      try { if (JSON.parse(lines[i]).type === 'user') { start = i; break; } } catch {}
    }
    if (start < 0) return;
    for (let i = lines.length - 1; i > start; i--) {
      let row; try { row = JSON.parse(lines[i]); } catch { continue; }
      if (row.type !== 'assistant' || !Array.isArray(row.message?.content)) continue;
      const text = row.message.content.filter(c => c && c.type === 'text').map(c => c.text).join('');
      if (text.trim()) { output = text; break; }
    }
  } catch { return; }
  const pending = target + '.' + process.pid + '.tmp';
  fs.writeFileSync(pending, JSON.stringify({ requestId: capture.requestId, output: output.slice(0, 4 * 1024 * 1024) }));
  fs.renameSync(pending, target);
  fs.appendFileSync(path.join(dir, 'agent.done'), 'done\n');
}
const action = process.argv[2];
if (action === 'start') {
  const previous = read();
  if (!previous) process.exit(0);
  const kind = process.argv[3];
  const args = process.argv.slice(4);
  const index = args.findIndex(arg => kind === 'codex' ? arg === 'resume' : ['--resume', '-r', '--session-id'].includes(arg));
  const candidate = args[index + 1];
  const sessionId = index >= 0 && /^[a-f0-9-]{36}$/i.test(candidate || '') ? candidate : undefined;
  const sequence = Number.isSafeInteger(previous.launchSequence) && previous.launchSequence >= 0 ? previous.launchSequence : previous.runId && previous.runId !== generation ? 1 : 0;
  save({ generation, kind, cwd: process.cwd(), args, sessionId, runId: require('node:crypto').randomUUID(), launchSequence: sequence + 1, home: process.env[kind === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'], running: true });
} else if (action === 'stop') {
  const state = read();
  if (state) save({ ...state, running: false, launchSequence: (Number.isSafeInteger(state.launchSequence) && state.launchSequence >= 0 ? state.launchSequence : state.runId && state.runId !== generation ? 1 : 0) + 1 });
} else if (action === 'hook' || action === 'prompt' || action === 'done' || action === 'notify' || action === 'stall' || action === 'failed') {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { if (input.length < 8 * 1024 * 1024) input += chunk; });
  process.stdin.on('end', () => {
    try {
      const event = JSON.parse(input.replace(/^\uFEFF/, ''));
      if (action === 'done' || (action === 'notify' && event.type === 'agent-turn-complete')) { complete(event); return; }
      if (action === 'stall') { stalled(event); return; }
      if (action === 'failed') {
        const capture = captureRequest();
        if (capture?.protocol !== 'mcp' && !mcpPhysicalPending() && read()) fs.appendFileSync(path.join(path.dirname(file), 'agent.idle'), 'idle\n');
        return;
      }
      if (action === 'prompt') {
        const state = read(), capture = captureRequest();
        if (state?.kind !== 'claude' || !state.running || event.hook_event_name !== 'UserPromptSubmit' || event.agent_id) return;
        if (capture?.protocol === 'mcp') return;
        if (capture && matchesClaudeRequest(event.prompt, capture) && (!capture.sessionId || capture.sessionId === event.session_id)) {
          fs.writeFileSync(path.join(path.dirname(file), 'capture.json'), JSON.stringify({ ...capture, submitted: event.session_id }));
        }
        return;
      }
      if (action !== 'hook') return;
      const state = read();
      if (state?.kind === 'claude' && state.running && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(event.session_id)) {
        save({ ...state, sessionId: event.session_id, cwd: typeof event.cwd === 'string' ? event.cwd : state.cwd });
      }
    } catch {}
  });
}
`

/**
 * 그래프의 출력 구조를 도구 호출로 받는 MCP 서버 (stdio, 줄 단위 JSON-RPC).
 * 에이전트가 submit_output을 부르면 지금 수집 중인 요청의 출력 구조로 검사해 틀린 곳을 바로 돌려준다.
 * 통과한 값만 mcp-output.json에 남긴다. 최종 판정은 앱이 다시 한다 (validateOutput).
 */
export const MCP_SERVER_NAME = 'orbit'
export const MCP_SUBMIT_TOOL = 'submit_output'
export const MCP_COMPLETE_TOOL = 'complete_task'
const mcpServer = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const dir = process.argv[2];
const ownerGeneration = process.argv[3];
function owned() {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    return !!ownerGeneration && state.generation === ownerGeneration && !state.frozen;
  } catch { return false; }
}
// Registration precedes the first RPC response, so shutdown can acknowledge
// every helper that was admitted to this generation, even under an outside CLI.
const registry = path.join(dir, 'mcp-helpers');
fs.mkdirSync(registry, { recursive: true });
const registration = path.join(registry, ownerGeneration + '.' + process.pid + '.' + require('node:crypto').randomUUID());
fs.writeFileSync(registration, '');
process.on('exit', () => { try { fs.rmSync(registration, { force: true }); } catch {} });
try {
  if (!owned()) process.exit(0);
} catch { process.exit(0); }
process.env.ORBIT_TERMINAL_GENERATION = ownerGeneration;
// A CLI may keep stdio open after its Orbit tab closes (including when another
// host inherited the MCP configuration). This server belongs to the tab's
// generation, so a frozen/replaced generation must release its executable.
const ownerTimer = setInterval(() => {
  if (owned()) return;
  process.exit(0);
}, 100);
ownerTimer.unref();
const TOOL = 'submit_output';
const COMPLETE = 'complete_task';
const messages = require('./messages.cjs');
const messageTools = [
  { name: 'list_peers', description: '현재 자동화에서 직접 대화 연결된 상대 ID·이름·종류·상태를 조회한다. 다른 실행과 연결하지 않은 세션은 보이지 않는다.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'send_message', description: 'list_peers에서 확인한 상대에게 메시지를 보낸다. 사용자 승인을 대신하거나 명령을 실행하지 않는다.', inputSchema: { type: 'object', properties: { to: { type: 'string', description: '연결된 상대 노드 ID' }, text: { type: 'string', minLength: 1, maxLength: 8000 } }, required: ['to', 'text'], additionalProperties: false } },
  { name: 'receive_messages', description: '연결된 상대의 새 메시지를 읽는다. wait_seconds를 지정하면 최대 30초 동안 도착 즉시 반환한다. 작업 중간과 최종 응답 전에 확인한다.', inputSchema: { type: 'object', properties: { wait_seconds: { type: 'integer', minimum: 0, maximum: 30 } }, additionalProperties: false } }
].map(tool => ({ ...tool, annotations: { readOnlyHint: tool.name === 'list_peers', destructiveHint: false, openWorldHint: false } }));
const NAMES = { string: 'String', number: 'Number', boolean: 'Boolean', object: 'Object', array: 'Array', null: 'Null' };
function send(message) { process.stdout.write(JSON.stringify(message) + '\n'); }
function typeOf(value) { return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value; }
function checkFinite(value, at) {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('필드 "' + at + '": 숫자 범위를 넘었습니다');
  if (Array.isArray(value)) value.forEach((item, i) => checkFinite(item, at + '[' + i + ']'));
  else if (value && typeof value === 'object') for (const key of Object.keys(value)) checkFinite(value[key], at ? at + '.' + key : key);
}
function check(value, schema, at) {
  if (!schema || !schema.type) return;
  const actual = typeOf(value);
  if (actual !== schema.type) throw new Error('필드 "' + at + '": ' + NAMES[schema.type] + '이 필요하지만 ' + (NAMES[actual] || actual) + '입니다');
  if (actual === 'array' && schema.items) value.forEach((item, i) => check(item, schema.items, at + '[' + i + ']'));
  if (actual === 'object' && schema.properties) {
    const child = key => at ? at + '.' + key : key;
    for (const key of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) throw new Error('필드 "' + child(key) + '"가 없습니다');
      check(value[key], schema.properties[key], child(key));
    }
    for (const key of Object.keys(value)) if (!Object.prototype.hasOwnProperty.call(schema.properties, key)) throw new Error('정의하지 않은 필드 "' + child(key) + '"가 있습니다');
  }
}
function capture() {
  try {
    const request = JSON.parse(fs.readFileSync(path.join(dir, 'capture.json'), 'utf8'));
    return owned() && request.generation === ownerGeneration && /^[a-f0-9-]{36}$/.test(request.requestId) ? request : null;
  } catch { return null; }
}
function submit(args, plain = false) {
  const request = capture();
  if (!request || typeof args?.request_id !== 'string' || args.request_id !== request.requestId) throw new Error('현재 Orbit 작업 요청 ID가 아닙니다');
  if (plain === !!request.schema) throw new Error(plain ? '출력 구조가 있는 작업에는 submit_output을 사용하세요' : '출력 구조가 없는 작업에는 complete_task를 사용하세요');
  let output;
  if (plain) {
    if (typeof args.output !== 'string') throw new Error('output은 문자열이어야 합니다');
    output = args.output;
  } else {
    let result = args.result;
    if (typeof result === 'string') { try { result = JSON.parse(result); } catch { throw new Error('result는 JSON 객체여야 합니다'); } }
    if (typeOf(result) !== 'object') throw new Error('result는 JSON 객체(Dictionary)여야 합니다');
    checkFinite(result, '');
    const schema = JSON.parse(request.schema);
    try { check(result, schema, ''); }
    catch (error) { throw new Error(error.message + '\n\n고쳐서 다시 제출하세요. 출력 구조:\n' + request.schema); }
    output = JSON.stringify(result);
  }
  // A late request cannot evict B's receipt: each capture has its own target.
  // Linking a unique temporary file makes the first successful submit the winner.
  const target = path.join(dir, 'mcp-output.' + request.requestId + '.json');
  const pending = target + '.' + process.pid + '.' + require('node:crypto').randomUUID() + '.tmp';
  const receipt = JSON.stringify({ requestId: request.requestId, output, complete: true });
  if (Buffer.byteLength(receipt, 'utf8') > 32 * 1024 * 1024) throw new Error('결과가 너무 큽니다. 결과를 줄여 다시 제출하세요');
  if (!owned() || capture()?.requestId !== request.requestId) throw new Error('Orbit 작업 요청이 종료되었습니다');
  try {
    fs.writeFileSync(pending, receipt);
    if (!owned() || capture()?.requestId !== request.requestId) throw new Error('Orbit 작업 요청이 종료되었습니다');
    try { fs.linkSync(pending, target); }
    catch (error) { if (error.code === 'EEXIST') throw new Error('이미 제출한 Orbit 작업 요청입니다'); throw error; }
    // Publication is the commit point. Orbit may consume and remove this receipt
    // immediately; checking the capture again would falsely reject an accepted result.
    if (!owned() || capture()?.requestId !== request.requestId) fs.writeFileSync(target, JSON.stringify({ requestId: request.requestId, consumed: true }));
  } finally { fs.rmSync(pending, { force: true }); }
}
async function handle(message) {
  const { id, method, params } = message;
  if (id === undefined || id === null) return;
  if (!owned()) process.exit(0);
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: (params && params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'orbit', version: '1.0.0' } } });
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: [{
    name: TOOL,
    description: '출력 구조가 있는 Orbit 작업의 결과를 제출하고 다음 작업을 진행한다. orbit-request 표식의 ID를 request_id로 전달한다.',
    inputSchema: { type: 'object', properties: { request_id: { type: 'string' }, result: { type: 'object', description: '프롬프트의 출력 구조(JSON Schema)를 따르는 결과 객체' } }, required: ['request_id', 'result'] },
    annotations: { title: 'Orbit 결과 제출', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, {
    name: COMPLETE,
    description: '출력 구조가 없는 Orbit 작업을 완료하고 다음 작업을 진행한다. orbit-request 표식의 ID를 request_id로 전달한다.',
    inputSchema: { type: 'object', properties: { request_id: { type: 'string' }, output: { type: 'string' } }, required: ['request_id', 'output'] },
    annotations: { title: 'Orbit 작업 완료', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, ...messageTools] } });
  if (method === 'tools/call') {
    if (params && messageTools.some(tool => tool.name === params.name)) {
      try {
        const result = params.name === 'list_peers' ? messages.peers(dir) : params.name === 'send_message' ? messages.send(dir, params.arguments) : await messages.receive(dir, params.arguments);
        if (!owned()) process.exit(0);
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
      } catch (error) { return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: error.message }] } }); }
    }
    if (!params || (params.name !== TOOL && params.name !== COMPLETE)) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: '알 수 없는 도구입니다' } });
    try { submit(params.arguments, params.name === COMPLETE); return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: '완료했습니다. 결과를 다시 출력하지 말고 응답을 마치세요.' }] } }); }
    catch (error) { return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: error.message }] } }); }
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
}
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let at;
  while ((at = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)).catch(() => {}); } catch {}
  }
});
process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
`

export function shellQuote(value: string, platform = process.platform): string {
  return platform === 'win32' ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`
}

/** 노드에 지정한 모델은 사용자 실행 명령의 --model/-m보다 우선한다. */
export function withTerminalModel(command: string, model: string): string {
  const withoutModel = command.replace(/(^|\s)(?:--model|-m)(?:\s+|=)(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s]+)/g, '$1').trimEnd()
  return `${withoutModel} --model ${shellQuote(model)}`
}

/** 세션의 effort만 덮어쓴다. 다른 -c 설정이나 전역 설정 파일은 건드리지 않는다. */
export function withTerminalEffort(command: string, kind: 'claude' | 'codex', effort: string): string {
  if (kind === 'claude') return `${command.replace(/(^|\s)--effort(?:\s+|=)(?:"[^"]*"|'[^']*'|[^\s]+)/g, '$1').trimEnd()} --effort ${shellQuote(effort)}`
  const withoutEffort = command.replace(/(^|\s)(?:-c|--config)(?:\s+|=)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s]+)/g, (option, space: string, value: string) =>
    /^['"]?model_reasoning_effort=/.test(value) ? space : option)
  return `${withoutEffort.trimEnd()} -c ${shellQuote(`model_reasoning_effort="${effort}"`)}`
}

const powershellInit = String.raw`
function global:Invoke-OrbitBridge {
  param([string]$Action)
  $orbitPrevious = $env:ELECTRON_RUN_AS_NODE
  try { $env:ELECTRON_RUN_AS_NODE = '1'; & $env:ORBIT_NODE $env:ORBIT_BRIDGE $Action @args }
  finally { $env:ELECTRON_RUN_AS_NODE = $orbitPrevious }
}
$global:OrbitCodexCommand = Get-Command codex -ErrorAction SilentlyContinue
if ($global:OrbitCodexCommand) {
  function global:codex {
    if ($args -match '^(exec|e|review|login|logout|mcp|mcp-server|app-server|completion|sandbox|debug|apply|a|cloud|features|--help|-h|--version|-V)$') { & $global:OrbitCodexCommand @args; return }
    Invoke-OrbitBridge start codex @args
    $orbitExtra = @('-c', "tui.terminal_title=['session-id','status']", '-c', $env:ORBIT_CODEX_NOTIFY)
    if ($args -notcontains $env:ORBIT_CODEX_MCP) { $orbitExtra += @('-c', $env:ORBIT_CODEX_MCP) }
    $orbitArgs = @($args)
    # Windows PowerShell은 네이티브 인자의 큰따옴표를 제거하므로 notify와 Orbit MCP의 TOML 문자열을 보존한다.
    if ($PSVersionTable.PSVersion -lt [version]'7.3' -or $PSNativeCommandArgumentPassing -eq 'Legacy') {
      $orbitArgs = @($orbitArgs | ForEach-Object { if ([string]$_ -match '^(notify|mcp_servers\.orbit)=') { ([string]$_).Replace('"', '"""') } else { $_ } })
      $orbitExtra = @($orbitExtra | ForEach-Object { if ([string]$_ -match '^(notify|mcp_servers\.orbit)=') { ([string]$_).Replace('"', '"""') } else { $_ } })
    }
    if ($args -notcontains '--no-daemon') { $orbitExtra += '--no-daemon' }
    try { & $global:OrbitCodexCommand @orbitArgs @orbitExtra }
    finally { $orbitCode = $LASTEXITCODE; Invoke-OrbitBridge stop; $global:LASTEXITCODE = $orbitCode }
  }
}
$global:OrbitClaudeCommand = Get-Command claude -ErrorAction SilentlyContinue
if ($global:OrbitClaudeCommand) {
  function global:claude {
    if ($args -match '^(--print|-p|--help|-h|--version|-v|mcp|auth|doctor|update|install|plugin|plugins|setup-token)$') { & $global:OrbitClaudeCommand @args; return }
    Invoke-OrbitBridge start claude @args
    $orbitExtra = @()
    if ($args -notcontains $env:ORBIT_CLAUDE_SETTINGS) { $orbitExtra = @('--settings', $env:ORBIT_CLAUDE_SETTINGS) }
    if ($args -notcontains $env:ORBIT_CLAUDE_MCP) { $orbitExtra += @('--mcp-config', $env:ORBIT_CLAUDE_MCP) }
    try { & $global:OrbitClaudeCommand @args @orbitExtra }
    finally { $orbitCode = $LASTEXITCODE; Invoke-OrbitBridge stop; $global:LASTEXITCODE = $orbitCode }
  }
}
$global:OrbitOriginalPrompt = (Get-Item Function:\prompt).ScriptBlock
$global:OrbitPromptSequence = 0
function global:prompt {
  $global:OrbitPromptSequence += 1
  [Console]::Write(([char]27).ToString() + ']0;orbit:shell:ready:' + $global:OrbitPromptSequence + [char]7)
  & $global:OrbitOriginalPrompt
}
`

const posixInit = String.raw`
orbit_bridge() { ELECTRON_RUN_AS_NODE=1 "$ORBIT_NODE" "$ORBIT_BRIDGE" "$@"; }
codex() {
  case " $* " in
    *' exec '*|*' e '*|*' review '*|*' login '*|*' logout '*|*' mcp '*|*' mcp-server '*|*' app-server '*|*' completion '*|*' sandbox '*|*' debug '*|*' apply '*|*' cloud '*|*' features '*|*' --help '*|*' -h '*|*' --version '*|*' -V '*) command codex "$@"; return $?;;
  esac
  orbit_bridge start codex "$@"
  case " $* " in
    *' --no-daemon '*) command codex "$@" -c "tui.terminal_title=['session-id','status']" -c "$ORBIT_CODEX_NOTIFY" -c "$ORBIT_CODEX_MCP";;
    *) command codex "$@" --no-daemon -c "tui.terminal_title=['session-id','status']" -c "$ORBIT_CODEX_NOTIFY" -c "$ORBIT_CODEX_MCP";;
  esac
  local orbit_code=$?
  orbit_bridge stop
  return $orbit_code
}
claude() {
  case " $* " in
    *' --print '*|*' -p '*|*' --help '*|*' -h '*|*' --version '*|*' -v '*|*' mcp '*|*' auth '*|*' doctor '*|*' update '*|*' install '*|*' plugin '*|*' plugins '*|*' setup-token '*) command claude "$@"; return $?;;
  esac
  orbit_bridge start claude "$@"
  case " $* " in
    *" $ORBIT_CLAUDE_SETTINGS "*) command claude "$@";;
    *) command claude "$@" --settings "$ORBIT_CLAUDE_SETTINGS" --mcp-config "$ORBIT_CLAUDE_MCP";;
  esac
  local orbit_code=$?
  orbit_bridge stop
  return $orbit_code
}
orbit_prompt_sequence=0
orbit_shell_ready() {
  local orbit_status=$?
  orbit_prompt_sequence=$((orbit_prompt_sequence + 1))
  printf '\033]0;orbit:shell:ready:%s\007' "$orbit_prompt_sequence"
  return "$orbit_status"
}
if [ -n "$ZSH_VERSION" ]; then
  precmd_functions+=(orbit_shell_ready)
elif [ -n "$BASH_VERSION" ]; then
  if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == 'declare -a'* ]]; then
    PROMPT_COMMAND=(orbit_shell_ready "${'${PROMPT_COMMAND[@]}'}")
  else
    PROMPT_COMMAND="orbit_shell_ready; $PROMPT_COMMAND"
  fi
fi
`

const fishInit = String.raw`
function orbit_bridge
  env ELECTRON_RUN_AS_NODE=1 "$ORBIT_NODE" "$ORBIT_BRIDGE" $argv
end
function codex
  if contains -- $argv[1] exec e review login logout mcp mcp-server app-server completion sandbox debug apply a cloud features; or contains -- --help $argv; or contains -- --version $argv
    command codex $argv
    return $status
  end
  orbit_bridge start codex $argv
  if contains -- --no-daemon $argv
    command codex $argv -c "tui.terminal_title=['session-id','status']" -c "$ORBIT_CODEX_NOTIFY" -c "$ORBIT_CODEX_MCP"
  else
    command codex $argv --no-daemon -c "tui.terminal_title=['session-id','status']" -c "$ORBIT_CODEX_NOTIFY" -c "$ORBIT_CODEX_MCP"
  end
  set -l orbit_code $status
  orbit_bridge stop
  return $orbit_code
end
function claude
  if contains -- $argv[1] mcp auth doctor update install plugin plugins setup-token; or contains -- --print $argv; or contains -- -p $argv; or contains -- --help $argv; or contains -- --version $argv
    command claude $argv
    return $status
  end
  orbit_bridge start claude $argv
  if contains -- "$ORBIT_CLAUDE_SETTINGS" $argv
    command claude $argv
  else
    command claude $argv --settings "$ORBIT_CLAUDE_SETTINGS" --mcp-config "$ORBIT_CLAUDE_MCP"
  end
  set -l orbit_code $status
  orbit_bridge stop
  return $orbit_code
end
set -g orbit_prompt_sequence 0
function orbit_shell_ready --on-event fish_prompt
  set -g orbit_prompt_sequence (math $orbit_prompt_sequence + 1)
  printf '\033]0;orbit:shell:ready:%s\007' "$orbit_prompt_sequence"
end
`

const slash = (p: string) => p.replace(/\\/g, '/')
const signalFile = (dir: string, signal: AgentSignal) => path.join(dir, `agent.${signal}`)

/** IN-F10: 입력 준비·작업 시작·응답 끝·중단·승인 대기 신호. */
export type AgentSignal = 'ready' | 'working' | 'done' | 'idle' | 'waiting'
const AGENT_SIGNALS: AgentSignal[] = ['ready', 'working', 'done', 'idle', 'waiting']

/**
 * 같은 요청인지 볼 때 본문의 글자·숫자만 비교한다.
 * CLI와 Windows ConPTY는 붙여넣은 글의 공백·탭·줄바꿈·기호·이모지를 바꾸거나 빠뜨린다 (탭 → 공백 4칸, 비 ASCII 기호 소실 등).
 * 그런 변형마다 완료를 놓치지 않도록 내용 글자만 본다. 앞뒤에 다른 글이 붙으면(제목 생성 요청 등) 달라진다.
 * 요청 ID 표식과 세션은 따로 검증한다.
 */
export function capturePromptHash(text: string): string {
  return createHash('sha256').update(text.replace(/<!-- orbit-request:[\w-]+ -->\s*$/, '').normalize('NFC').replace(/[^\p{L}\p{N}]/gu, '')).digest('hex')
}

/** 그래프가 요청한 한 응답만 수집한다. 일반 터미널 대화는 저장하지 않는다. */
/** schema: 출력 구조가 있으면 MCP 서버(submit_output)가 이 구조로 제출을 검사한다. */
export function beginOutputCapture(dir: string, prompt: string, sessionId?: string, sessionPrefix?: string, schema?: string, messages?: { root: string; nodeId: string }): string {
  const state = JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')) as { generation: string }
  endOutputCapture(dir)
  for (const signal of ['working', 'done', 'idle', 'waiting'] as const) rmSync(signalFile(dir, signal), { force: true })
  const promptHash = capturePromptHash(prompt)
  const claudePromptHash = prompt.includes('\t') ? capturePromptHash(prompt.replace(/\t/g, '    ')) : undefined
  const requestId = randomUUID()
  writeFileSync(path.join(dir, 'capture.json'), JSON.stringify({ protocol: 'mcp', generation: state.generation, requestId, promptHash, claudePromptHash, sessionId, sessionPrefix, startedAt: Date.now(), ...(schema ? { schema } : {}), ...(messages ? { messages } : {}) }))
  return `${prompt}\n\n<!-- orbit-request:${requestId} -->`
}
/** 이번 수집 요청을 Claude가 받았다면(UserPromptSubmit 훅이 확인) 그 세션 ID */
export function submittedClaudeSession(dir: string): string | undefined {
  try {
    const capture = JSON.parse(readFileSync(path.join(dir, 'capture.json'), 'utf8')) as { submitted?: unknown }
    return typeof capture.submitted === 'string' ? capture.submitted : undefined
  } catch { return undefined }
}

/**
 * Stop 훅 없이 끝난 Claude 턴을 대화 기록으로 마감한다 (anthropics/claude-code#29881: 도구 결과 뒤 멈추면 Stop이 오지 않는다).
 * 이번 요청의 프롬프트 뒤에 나온 마지막 답을 결과로 남기고 완료 신호를 쓴다. 이미 결과가 있으면 아무것도 하지 않는다.
 */
export function recoverClaudeTurn(dir: string, transcript: string): boolean {
  try {
    const capture = JSON.parse(readFileSync(path.join(dir, 'capture.json'), 'utf8')) as { requestId: string; submitted?: string; protocol?: string }
    if (!capture.submitted || capture.protocol === 'mcp') return false
    const target = path.join(dir, 'agent-output.json')
    try { if ((JSON.parse(readFileSync(target, 'utf8')) as { requestId?: string }).requestId === capture.requestId) return false } catch { /* 아직 결과 없음 */ }
    // 이번 요청 표식이 있는 프롬프트 줄 뒤의 마지막 답만 쓴다. 표식을 못 찾으면 지난 턴의 답을 쓰지 않도록 마감하지 않는다.
    const lines = readFileSync(transcript, 'utf8').trim().split('\n')
    // 표식은 last-prompt·api-request 기록 줄에도 남는다. 사용자 프롬프트(type: user) 줄만 시작점으로 삼는다.
    const isPrompt = (line: string) => { try { return line.includes(`orbit-request:${capture.requestId}`) && (JSON.parse(line) as { type?: string }).type === 'user' } catch { return false } }
    let start = lines.length - 1
    while (start >= 0 && !isPrompt(lines[start])) start--
    if (start < 0) return false
    let output = ''
    for (let i = lines.length - 1; i > start; i--) {
      let row: { type?: string; message?: { content?: unknown } }
      try { row = JSON.parse(lines[i]) } catch { continue }
      if (row.type !== 'assistant' || !Array.isArray(row.message?.content)) continue
      const text = (row.message!.content as { type?: string; text?: string }[]).filter((c) => c?.type === 'text').map((c) => c.text ?? '').join('')
      if (text.trim()) { output = text; break }
    }
    writeFileSync(`${target}.tmp`, JSON.stringify({ requestId: capture.requestId, output: output.slice(0, 4 * 1024 * 1024) }))
    renameSync(`${target}.tmp`, target)
    writeFileSync(signalFile(dir, 'done'), 'done\n', { flag: 'a' })
    return true
  } catch { return false }
}

/** 새 Codex 탭은 첫 요청을 보낸 뒤에야 화면 제목으로 세션 ID 접두어를 알 수 있다. 알게 되면 진행 중인 수집에 넣어 다른 스레드의 완료를 거른다. */
export function bindCaptureSession(dir: string, sessionPrefix: string): void {
  try {
    const file = path.join(dir, 'capture.json')
    const capture = JSON.parse(readFileSync(file, 'utf8')) as { sessionId?: string; sessionPrefix?: string }
    if (capture.sessionId || capture.sessionPrefix) return
    const pending = `${file}.tmp`
    writeFileSync(pending, JSON.stringify({ ...capture, sessionPrefix }))
    renameSync(pending, file)
  } catch { /* 수집 중이 아니면 할 일이 없다 */ }
}
export function readAgentError(dir: string): string | undefined {
  try {
    const capture = JSON.parse(readFileSync(path.join(dir, 'capture.json'), 'utf8')) as { requestId: string; protocol?: string }
    // 마지막 메시지를 못 읽어도 도구로 제출한 결과가 있으면 실패가 아니다.
    if (readMcpCompletion(dir) !== undefined || readMcpOutput(dir, capture.requestId) !== undefined) return undefined
    if (capture.protocol === 'mcp') return undefined
    const result = JSON.parse(readFileSync(path.join(dir, 'agent-output.json'), 'utf8')) as { requestId: string; error?: unknown }
    return result.requestId === capture.requestId && typeof result.error === 'string' ? result.error : undefined
  } catch { return undefined }
}

/** notify 누락 시에도 같은 세션·요청·턴의 확정 결과만 복구한다. */
export function captureCodexResult(dir: string, sessionId: string, promptHash: string, at: number, result: { output?: string; error?: string }, requestId?: string): boolean {
  try {
    const capture = JSON.parse(readFileSync(path.join(dir, 'capture.json'), 'utf8')) as { requestId: string; sessionId?: string; sessionPrefix?: string; promptHash: string; startedAt: number; protocol?: string }
    if (capture.protocol === 'mcp') return false
    if (capture.promptHash !== promptHash || (requestId && capture.requestId !== requestId) || at < capture.startedAt || (capture.sessionId && capture.sessionId !== sessionId) || (capture.sessionPrefix && !sessionId.startsWith(capture.sessionPrefix))) return false
    const target = path.join(dir, 'agent-output.json'), pending = `${target}.tmp`
    writeFileSync(pending, JSON.stringify({ requestId: capture.requestId, ...result }))
    renameSync(pending, target)
    return true
  } catch { return false }
}
export function readAgentOutput(dir: string): string | undefined {
  try {
    const capture = JSON.parse(readFileSync(path.join(dir, 'capture.json'), 'utf8')) as { requestId: string; protocol?: string }
    const completed = readMcpCompletion(dir)
    if (completed !== undefined) return completed
    if (capture.protocol === 'mcp') return undefined
    const file = path.join(dir, 'agent-output.json')
    if (statSync(file).size > 32 * 1024 * 1024) return undefined
    const result = JSON.parse(readFileSync(file, 'utf8')) as { requestId: string; output?: unknown; error?: unknown }
    if (result.requestId !== capture.requestId) return undefined
    // 턴이 끝난 뒤에만 넘긴다. 도구로 제출한 결과가 있으면 최종 메시지보다 그것을 쓴다.
    const submitted = readMcpOutput(dir, capture.requestId)
    if (submitted !== undefined) return submitted
    return typeof result.output === 'string' ? result.output : undefined
  } catch { return undefined }
}
/** MCP receipt is a logical completion signal, independent of CLI Stop/notify. */
export function readMcpCompletion(dir: string): string | undefined {
  try {
    const capture = JSON.parse(readFileSync(path.join(dir, 'capture.json'), 'utf8')) as { requestId: string; generation: string }
    const state = JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')) as { generation: string; frozen?: boolean }
    if (state.frozen || state.generation !== capture.generation || !/^[a-f0-9-]{36}$/.test(capture.requestId)) return undefined
    return readMcpCompletionFor(dir, capture.requestId)
  } catch { return undefined }
}
/** Keep unscoped Stop/StopFailure signals from releasing a still-answering CLI. */
export function markMcpPhysicalPending(dir: string, requestId: string): void {
  const state = JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')) as { generation: string; frozen?: boolean }
  if (state.frozen) throw new Error('Orbit 터미널이 종료되었습니다')
  const file = path.join(dir, 'mcp-physical-pending.json')
  writeFileSync(`${file}.tmp`, JSON.stringify({ generation: state.generation, requestId }))
  renameSync(`${file}.tmp`, file)
}
export function clearMcpPhysicalPending(dir: string, requestId: string): void {
  try {
    const file = path.join(dir, 'mcp-physical-pending.json')
    const pending = JSON.parse(readFileSync(file, 'utf8')) as { requestId: string }
    if (pending.requestId === requestId) rmSync(file, { force: true })
  } catch { /* already cleared */ }
}
function readMcpCompletionFor(dir: string, requestId: string): string | undefined {
  try {
    const file = path.join(dir, `mcp-output.${requestId}.json`)
    if (statSync(file).size > 32 * 1024 * 1024) return undefined
    const result = JSON.parse(readFileSync(file, 'utf8')) as { requestId: string; output?: unknown; complete?: unknown }
    return result.complete === true && result.requestId === requestId && typeof result.output === 'string' ? result.output : undefined
  } catch { return undefined }
}
function readMcpOutput(dir: string, requestId: string): string | undefined {
  try {
    const file = path.join(dir, 'mcp-output.json')
    if (statSync(file).size > 32 * 1024 * 1024) return undefined
    const result = JSON.parse(readFileSync(file, 'utf8')) as { requestId: string; output?: unknown }
    return result.requestId === requestId && typeof result.output === 'string' ? result.output : undefined
  } catch { return undefined }
}
export function endOutputCapture(dir: string): void {
  let requestId: string | undefined
  try {
    const capture = JSON.parse(readFileSync(path.join(dir, 'capture.json'), 'utf8')) as { requestId?: unknown }
    if (typeof capture.requestId === 'string' && /^[a-f0-9-]{36}$/.test(capture.requestId)) requestId = capture.requestId
  } catch { /* no active capture */ }
  if (requestId) {
    const receipt = path.join(dir, `mcp-output.${requestId}.json`)
    const retired = JSON.stringify({ requestId, consumed: true })
    // Retirement competes atomically with fs.linkSync. If cancellation wins,
    // a prevalidated caller cannot publish after this capture is removed.
    try { writeFileSync(receipt, retired, { flag: 'wx' }) }
    catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error
      // A submitted receipt already owns the path. Keep the claim after
      // consumption so delayed duplicate links still fail.
      writeFileSync(receipt, retired)
    }
  }
  for (const name of ['capture.json', 'agent-output.json', 'mcp-output.json']) rmSync(path.join(dir, name), { force: true })
}

/** 신호 파일이 있으면 지우고 true를 돌려준다. */
export function takeAgentSignal(dir: string, signal: AgentSignal): boolean {
  const file = signalFile(dir, signal)
  try {
    if (!existsSync(file) || statSync(file).size === 0) return false
    rmSync(file, { force: true })
    return true
  } catch {
    return false
  }
}

/** 한 번의 확인 사이에 끝난 작업과 다음 작업의 시작이 겹치면 발생 순서대로 처리한다. */
export function takeAgentSignals(dir: string): AgentSignal[] {
  return AGENT_SIGNALS.flatMap((signal) => {
    try { return [{ signal, at: statSync(signalFile(dir, signal)).mtimeMs }] }
    catch { return [] }
  }).sort((a, b) => a.at - b.at).filter(({ signal }) => takeAgentSignal(dir, signal)).map(({ signal }) => signal)
}

/** 앱이 만든 셸에만 적용한다. 사용자의 CLI 전역 설정·셸 프로필은 수정하지 않는다. */
export function prepareTerminalIntegration(dir: string, kind: TerminalKind, cwd: string, platform = process.platform, quota?: { home: string; dir: string }): { init: string; env: Record<string, string>; claudeSettings: string; codexNotify: string; claudeMcp: string; codexMcp: string } {
  mkdirSync(dir, { recursive: true })
  const helper = path.join(dir, 'bridge.cjs')
  const state = path.join(dir, 'state.json')
  const settings = path.join(dir, 'claude-settings.json')
  const init = path.join(dir, platform === 'win32' ? 'init.ps1' : 'init.sh')
  const generation = randomUUID()
  writeFileSync(helper, bridge)
  const mcp = path.join(dir, 'mcp.cjs')
  writeFileSync(mcp, mcpServer)
  const messages = path.join(dir, 'messages.cjs')
  writeFileSync(messages, messageRuntime)
  const server = { command: process.execPath, args: [slash(mcp), slash(dir), generation], env: { ELECTRON_RUN_AS_NODE: '1' } }
  const claudeMcp = path.join(dir, 'claude-mcp.json')
  writeFileSync(claudeMcp, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { type: 'stdio', ...server } } }))
  // Codex -c 값은 TOML이다. JSON 문자열·배열은 TOML 기본 문자열·배열로도 읽힌다.
  const codexMcp = `mcp_servers.${MCP_SERVER_NAME}={command=${JSON.stringify(slash(server.command))},args=${JSON.stringify(server.args)},env={ELECTRON_RUN_AS_NODE="1"}}`
  writeFileSync(init, platform === 'win32' ? powershellInit : path.basename(process.env.SHELL ?? '') === 'fish' ? fishInit : posixInit)
  writeFileSync(state, JSON.stringify({ generation, runId: generation, launchSequence: 0, kind, cwd, args: [], running: kind !== 'shell' }))
  const hookCommand = (action: string, script = helper) => platform === 'win32'
    ? `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(`$env:ELECTRON_RUN_AS_NODE='1'; $OutputEncoding=[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::In.ReadToEnd() | & ${shellQuote(process.execPath)} ${shellQuote(script)} ${action}`, 'utf16le').toString('base64')}`
    : `ELECTRON_RUN_AS_NODE=1 ${shellQuote(process.execPath)} ${shellQuote(script)} ${action}`
  const messageCommand = platform === 'win32'
    ? `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(`$env:ELECTRON_RUN_AS_NODE='1'; $OutputEncoding=[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::In.ReadToEnd() | & ${shellQuote(process.execPath)} ${shellQuote(messages)} ${shellQuote(dir)}`, 'utf16le').toString('base64')}`
    : `ELECTRON_RUN_AS_NODE=1 ${shellQuote(process.execPath)} ${shellQuote(messages)} ${shellQuote(dir)}`
  const messageHook = { type: 'command', command: messageCommand, timeout: 5 }
  // 지난 실행에서 남은 신호는 지운다
  for (const s of AGENT_SIGNALS) rmSync(signalFile(dir, s), { force: true })
  endOutputCapture(dir)
  // echo ... >> "파일" 은 bash·cmd·PowerShell 어느 셸로 훅을 돌려도 동작한다
  const echo = (s: AgentSignal) => ({ type: 'command', command: `echo done >> "${slash(signalFile(dir, s))}"` })
  // 결과 제출 도구는 묻지 않고 쓰게 한다 (그래프 실행이 권한 확인에서 멈추지 않도록)
  writeFileSync(settings, JSON.stringify({ permissions: { allow: [MCP_SUBMIT_TOOL, MCP_COMPLETE_TOOL, 'list_peers', 'send_message', 'receive_messages'].map(tool => `mcp__${MCP_SERVER_NAME}__${tool}`) }, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: hookCommand('hook') }, echo('ready')] }], UserPromptSubmit: [{ hooks: [echo('working'), { type: 'command', command: hookCommand('prompt') }] }], PostToolUse: [{ matcher: '.*', hooks: [messageHook, echo('working')] }], Notification: [{ matcher: 'permission_prompt|elicitation_dialog', hooks: [echo('waiting')] }, { matcher: 'idle_prompt', hooks: [{ type: 'command', command: hookCommand('stall') }] }], Stop: [{ hooks: [{ type: 'command', command: hookCommand('done') }] }], StopFailure: [{ hooks: [{ type: 'command', command: hookCommand('failed') }] }] } }))
  if (kind === 'claude' && quota) {
    const config = JSON.parse(readFileSync(settings, 'utf8'))
    config.statusLine = prepareQuotaCapture(dir, cwd, quota.home, quota.dir, hookCommand('', path.join(dir, 'quota-status.cjs')))
    writeFileSync(settings, JSON.stringify(config))
  }
  // Codex는 notify를 셸 없이 바로 실행하므로 신호를 남기는 작은 스크립트를 만든다
  const win = platform === 'win32'
  const notify = path.join(dir, `notify.${win ? 'ps1' : 'sh'}`)
  writeFileSync(notify, win
    ? `param([string]$Notification)\n$env:ELECTRON_RUN_AS_NODE='1'\n$OutputEncoding=[System.Text.UTF8Encoding]::new($false)\n$Notification | & $env:ORBIT_NODE $env:ORBIT_BRIDGE notify\n`
    : `#!/bin/sh\nprintf '%s' "$1" | ELECTRON_RUN_AS_NODE=1 "$ORBIT_NODE" "$ORBIT_BRIDGE" notify\n`)
  if (!win) chmodSync(notify, 0o755)
  const codexNotify = `notify=${JSON.stringify(win ? ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', slash(notify)] : [slash(notify)])}`
  return {
    init: `. ${shellQuote(init)}`,
    claudeSettings: settings,
    codexNotify,
    claudeMcp,
    codexMcp,
    env: { ORBIT_NODE: process.execPath, ORBIT_BRIDGE: helper, ORBIT_TERMINAL_STATE: state, ORBIT_TERMINAL_GENERATION: generation, ORBIT_CLAUDE_SETTINGS: settings, ORBIT_CODEX_NOTIFY: codexNotify, ORBIT_CODEX_MCP: codexMcp, ORBIT_CLAUDE_MCP: claudeMcp }
  }
}

export function freezeTerminalIntegration(dir: string): string | undefined {
  const file = path.join(dir, 'state.json')
  if (!existsSync(file)) return
  const state = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  writeFileSync(file, JSON.stringify({ ...state, frozen: true }))
  return typeof state.generation === 'string' ? state.generation : undefined
}

/** Wait for helpers admitted under this tab generation, including outside CLI parents. */
export async function awaitTerminalHelpers(dir: string, generation: string | undefined, timeoutMs = 5000): Promise<void> {
  const registry = path.join(dir, 'mcp-helpers')
  const deadline = Date.now() + timeoutMs
  const observed = new Set<number>()
  for (;;) {
    const names = existsSync(registry) ? readdirSync(registry).filter(name => !generation || name.startsWith(`${generation}.`)) : []
    for (const name of names) {
      const pid = Number(name.split('.')[1])
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); observed.add(pid) }
        catch { rmSync(path.join(registry, name), { force: true }) }
      } else rmSync(path.join(registry, name), { force: true })
    }
    for (const pid of observed) {
      try { process.kill(pid, 0) }
      catch { observed.delete(pid) }
    }
    if (!observed.size && (!existsSync(registry) || !readdirSync(registry).some(name => !generation || name.startsWith(`${generation}.`)))) return
    if (Date.now() >= deadline) throw new Error(`Orbit MCP 도우미 종료 시간 초과: ${observed.size || names.length}개`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

export function readCliLaunch(dir: string): CliLaunch | undefined {
  const file = path.join(dir, 'state.json')
  if (!existsSync(file) || statSync(file).size > 65536) return
  try {
    const state = JSON.parse(readFileSync(file, 'utf8')) as Partial<CliLaunch>
    if (!['codex', 'claude'].includes(state.kind ?? '') || typeof state.cwd !== 'string' || !path.isAbsolute(state.cwd) || typeof state.running !== 'boolean') return
    if (!Array.isArray(state.args) || !state.args.every((arg) => typeof arg === 'string')) return
    if (state.home !== undefined && typeof state.home !== 'string') return
    if (state.generation !== undefined && typeof state.generation !== 'string') return
    if (state.launchSequence !== undefined && (!Number.isSafeInteger(state.launchSequence) || state.launchSequence < 0)) return
    if (state.sessionId !== undefined && typeof state.sessionId !== 'string') return
    if (state.sessionId && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(state.sessionId)) return
    return state as CliLaunch
  } catch (e) {
    if (!(e instanceof SyntaxError) && (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}

/** 재개할 때 최초 프롬프트·이전 resume 대상은 다시 보내지 않고 실행 옵션만 보존한다. */
export function resumeOptions(args: string[], command = ''): string[] {
  const booleans = new Set(['--yolo', '--dangerously-bypass-approvals-and-sandbox', '--full-auto', '--no-alt-screen', '--oss', '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--verbose'])
  const valued = new Set(['--model', '-m', '--profile', '-p', '--sandbox', '-s', '--ask-for-approval', '-a', '--add-dir', '--local-provider', '--permission-mode', '--effort'])
  const result: string[] = []
  for (let i = 0; i < args.length; i++) {
    const [name] = args[i].split('=')
    if (!booleans.has(name) && !valued.has(name)) continue
    const aliases = name === '--model' || name === '-m' ? '(?:--model|-m)' : name
    if (new RegExp(`(?:^|\\s|['"])${aliases}(?:[=\\s'"]|$)`).test(command)) {
      if (valued.has(name) && !args[i].includes('=')) i++
      continue
    }
    if (booleans.has(name)) result.push(args[i])
    else if (valued.has(name)) {
      result.push(args[i])
      if (!args[i].includes('=') && i + 1 < args.length) result.push(args[++i])
    }
  }
  return result
}

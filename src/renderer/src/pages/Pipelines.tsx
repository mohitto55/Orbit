import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import cytoscape, { type Core, type NodeSingular } from 'cytoscape'
import edgehandles from 'cytoscape-edgehandles'
import { api, on } from '../api'
import type { DataShape, Design, FunctionParam, InnerValue, NodeKind, PipeEdge, PipeNode, Pipeline, RunState, Spec, Task, TerminalInfo } from '../types'
import {
  IF_PORT, COMPARE_OPS, isLogic, isExecPort, defaultValue,
  KIND_NAME,
  PARAM_TYPE_NAME,
  AGENT_PORT,
  isAgent,
  edgeShape,
  hasTerminalInput,
  LOOP_PORT,
  withInputPort,
  functionParams,
  isFunctionBoundary,
  withFunctionBoundary,
  SHAPE_NAME,
  TEMPLATE_SEP,
  dataItems,
  dataShape,
  dataValue,
  agentSchema,
  outputRefs,
  edgeProblem,
  fillOutputs,
  hasDataOut,
  hasInput,
  isDataEdge,
  innerValues,
  isData,
  liveNodes,
  newNodeId,
  nodeInput,
  nodeName,
  pipelineProblems,
  specTarget,
  uniqueName
} from '../types'
import { Badge, Empty, errorToast, toast, useDark } from '../ui'
import { useWheelZoom } from '../cyZoom'
import { defaultOutputFields, JsonTree, OutputFields } from '../StructuredData'
import { PipelineOutput } from '../PipelineOutput'
import { PipelineValue } from '../PipelineValue'
import { AgentOptionsFields } from '../AgentOptionsFields'
import { PaneDivider, usePipelineLayout } from '../PipelineLayout'
import { parseJson, structuredPrompt, toPointer } from '../../../core/structuredData'
import { useAutomation } from '../Automation'
import { isListShape, isOpenTask, sourceKind, messagePeers, withMessagePeers } from '../../../core/pipeline'
import { SourcePicker, type SourceOption } from '../SourcePicker'
import { SkillEditor } from '../SkillEditor'
import { SKILL_LOCATION_LABELS } from '../../../core/skillLocations'

cytoscape.use(edgehandles)

type Draft = Omit<Pipeline, 'file' | 'updated'>
type Sel = { node: string } | { edge: PipeEdge } | null
/** 끌기 시작한 출력 핀: 'data'면 실행 노드의 데이터 출력, 없으면 그 노드의 기본 출력 */
type OutPin = string | undefined
const sameEdge = (a: PipeEdge, b: PipeEdge) => a.from === b.from && a.to === b.to && a.pin === b.pin && a.fromPort === b.fromPort && a.toPort === b.toPort
const edgeKey = (e: PipeEdge) => JSON.stringify([e.from, e.to, e.pin, e.fromPort, e.toPort])
const edgeOf = (from: string, to: string, pin?: OutPin, toPort?: string): PipeEdge => ({ from, to, ...(pin ? isExecPort(pin) ? { fromPort: pin } : { pin: 'data' as const, ...(pin !== 'data' ? { fromPort: pin } : {}) } : {}), ...(toPort ? { toPort } : {}) })
const isPortNode = (n: PipeNode) => isAgent(n) || n.kind === 'template' || n.kind === 'foreach' || n.kind === 'add' || n.kind === 'if' || n.kind === 'print' || isLogic(n) || isFunctionBoundary(n)
type SkillItem = Awaited<ReturnType<typeof api.listSkills>>[number]
const skillOrigin = (s: SkillItem) => `${s.scope === 'user' ? '내 스킬' : '프로젝트'} (${SKILL_LOCATION_LABELS[s.location ?? 'claude']})`
type Env = { library: Pipeline[]; tasks: Task[]; skills: SkillItem[]; specs: Spec[]; designs: Design[]; terminals: TerminalInfo[] }

const KIND_LABEL = KIND_NAME
const SPEC_KINDS: NodeKind[] = ['spec', 'feature', 'ac']
const KIND_COLOR: Record<NodeKind, string> = {
  spec: '#4a7fb5',
  feature: '#4a7fb5',
  ac: '#4a7fb5',
  start: '#c2416b',
  claude: '#d97757',
  codex: '#10a37f',
  shell: '#8b919c',
  template: '#3a6fc4',
  'function-input': '#a353b9',
  'function-output': '#a353b9',
  foreach: '#aa782b',
  if: '#aa782b', compare: '#bd475a', and: '#bd475a', or: '#bd475a', not: '#bd475a', boolean: '#bd475a', number: '#359878',
  print: '#427eaa',
  complete: '#5a8f2e',
  terminal: '#2c8ba3',
  text: '#8a63d2',
  add: '#8a63d2',
  list: '#8a63d2',
  schema: '#2f9a8a',
  dictionary: '#8a63d2',
  property: '#8a63d2',
  item: '#8a63d2',
  join: '#8a63d2',
  task: '#b98a2e',
  skill: '#2f9a8a',
  design: '#6b7fa8'
}
/** 설계 노드에 보일 설계 이름 (시스템 공통 설계는 "공통 설계"로) */
const designLabel = (d: Pick<Design, 'title' | 'system'>) => d.title
const AGENT_KINDS: NodeKind[] = ['claude', 'codex', 'shell']
const STATUS_LABEL: Record<string, string> = { waiting: '대기', starting: '여는 중', running: '실행 중', done: '완료', failed: '실패', skipped: '건너뜀' }
const RUN_LABEL: Record<RunState['status'], string> = { running: '실행 중', done: '완료', failed: '실패', stopped: '중지됨' }

const short = (s: string, n = 26) => {
  const line = s.trim().split('\n')[0] ?? ''
  return line.length > n ? `${line.slice(0, n - 1)}…` : line
}

/*
 * 핀 (블루프린트처럼 왼쪽은 입력, 오른쪽은 출력).
 * ▶ 실행 핀: 실행 노드의 윗줄. 끝나면 다음을 실행한다.
 * ● 글 핀: 실행 노드의 아랫줄 왼쪽(프롬프트에 붙일 글)·오른쪽(셸의 명령 출력), 데이터 노드의 가운데.
 *   리스트 데이터는 ▦(작은 칸 아홉 개)로, 단일 데이터는 ●로 그린다.
 * 출력 핀은 채워서, 입력 핀은 테두리만 그린다. 오른쪽 출력 핀을 눌러 끌면 선을 잇는다.
 */
const PIN = 14
const EXEC_W = 190
const EXEC_H = 58
const DATA_W = 170
const DATA_H = 52
/** 실행 노드에서 실행 핀·글 핀의 세로 위치 (노드 가운데 기준) */
const EXEC_DY = -13
const DATA_DY = 13
const DATA_COLOR = '#8a63d2'
const TERMINAL_COLOR = '#2c8ba3'
const BOOL_COLOR = '#bd475a', NUMBER_COLOR = '#359878'
type Pin = { side: 'in' | 'out'; type: 'exec' | 'data'; dy: number; list?: boolean; terminal?: boolean; shape?: DataShape; id?: string; label?: string; hint?: string }
const pinColor = (pin: Pin, execColor: string) => pin.type === 'exec' ? execColor : pin.terminal ? TERMINAL_COLOR : pin.shape === 'task' ? KIND_COLOR.task : pin.shape === 'boolean' ? BOOL_COLOR : pin.shape === 'number' ? NUMBER_COLOR : DATA_COLOR
function pinsOf(kind: NodeKind): Pin[] {
  const list = dataShape({ kind }) === 'list'
  if (kind === 'terminal') return [{ side: 'out', type: 'data', dy: 0, terminal: true }]
  if (kind === 'task') return [{ side: 'out', type: 'data', dy: 0, shape: 'task' }]
  if (isData({ kind }) && !hasInput({ kind })) return [{ side: 'out', type: 'data', dy: 0, list }]
  if (kind === 'start') return [{ side: 'out', type: 'exec', dy: 0 }]
  if (kind === 'item') return [{ side: 'in', type: 'data', dy: 0, list: true }, { side: 'out', type: 'data', dy: 0 }]
  if (kind === 'boolean' || kind === 'number') return [{ side: 'in', type: 'data', dy: 0, shape: kind }, { side: 'out', type: 'data', dy: 0, shape: kind }]
  if (isData({ kind })) return [{ side: 'in', type: 'data', dy: 0, list }, { side: 'out', type: 'data', dy: 0, list }]
  return [
    { side: 'in', type: 'exec', dy: EXEC_DY },
    { side: 'out', type: 'exec', dy: EXEC_DY },
    { side: 'in', type: 'data', dy: DATA_DY, ...(kind === 'complete' ? { shape: 'task' as const } : {}) },
    ...(hasDataOut({ kind }) ? [{ side: 'out' as const, type: 'data' as const, dy: DATA_DY }] : [])
  ]
}

function functionGeometry(n: PipeNode, env: Env) {
  if (n.kind === 'print') return { width: 260, height: 112, pins: [
    { side: 'in', type: 'exec', dy: -10, label: '실행' }, { side: 'out', type: 'exec', dy: -10, label: '다음' },
    { side: 'in', type: 'data', dy: 22, label: '출력할 값' }
  ] as Pin[] }
  if (n.kind === 'if') return { width: 280, height: 128, pins: [
    { side: 'in', type: 'exec', dy: -18, label: '실행' },
    { side: 'in', type: 'data', dy: 20, id: IF_PORT.condition, shape: 'boolean', label: '조건', hint: 'Bool' },
    { side: 'out', type: 'exec', dy: -18, id: IF_PORT.yes, label: '참' },
    { side: 'out', type: 'exec', dy: 20, id: IF_PORT.no, label: '거짓' }
  ] as Pin[] }
  if (isLogic(n)) return { width: 280, height: n.kind === 'not' ? 76 : 100, pins: [
    ...functionParams(n, env).inputs.map((p, i): Pin => ({ side: 'in', type: 'data', id: p.id, label: p.name, hint: PARAM_TYPE_NAME[p.type], shape: p.type, dy: (n.kind === 'not' ? 8 : -4) + i * 28 })),
    { side: 'out', type: 'data', dy: n.kind === 'not' ? 8 : -4, shape: 'boolean', label: '결과', hint: 'Bool' }
  ] as Pin[] }
  if (n.kind === 'add') return { width: 260, height: 100, pins: [
    ...functionParams(n, env).inputs.map((p, i): Pin => ({ side: 'in', type: 'data', id: p.id, label: p.name, hint: '텍스트', dy: -4 + i * 28 })),
    { side: 'out', type: 'data', dy: -4, label: '결과', hint: '텍스트' }
  ] as Pin[] }
  if (isAgent(n)) return { width: 320, height: 168, pins: [
    { side: 'in', type: 'exec', dy: -38, label: '실행' },
    { side: 'out', type: 'exec', dy: -38, label: '실행' },
    { side: 'in', type: 'data', dy: -10, id: AGENT_PORT.prompt, label: '프롬프트' },
    { side: 'in', type: 'data', dy: 18, id: AGENT_PORT.terminal, terminal: true, label: '터미널' },
    { side: 'out', type: 'data', dy: 18, id: AGENT_PORT.terminal, terminal: true, label: '터미널' },
    { side: 'in', type: 'data', dy: 46, id: AGENT_PORT.schema, label: '출력 구조' },
    { side: 'out', type: 'data', dy: 46, id: AGENT_PORT.output, label: '응답' }
  ] as Pin[] }
  if (n.kind === 'foreach') return { width: 300, height: 158, pins: [
    { side: 'in', type: 'exec', dy: -33, label: '실행' },
    { side: 'in', type: 'data', dy: -5, id: LOOP_PORT.list, list: true, label: '리스트' },
    { side: 'out', type: 'exec', dy: -33, id: LOOP_PORT.body, label: '반복 본문' },
    { side: 'out', type: 'data', dy: -5, id: LOOP_PORT.item, label: '항목' },
    { side: 'out', type: 'data', dy: 23, id: LOOP_PORT.index, label: '인덱스 (0부터)' },
    { side: 'out', type: 'exec', dy: 51, id: LOOP_PORT.done, label: '완료' }
  ] as Pin[] }
  const { inputs, outputs } = functionParams(n, env)
  const height = 72 + Math.max(inputs.length, outputs.length) * 28
  const top = -height / 2 + 46
  const pins: Pin[] = [
    ...(n.kind !== 'function-input' ? [{ side: 'in' as const, type: 'exec' as const, dy: top, label: '실행' }] : []),
    ...(n.kind !== 'function-output' ? [{ side: 'out' as const, type: 'exec' as const, dy: top, label: '실행' }] : []),
    ...inputs.map((p, i): Pin => ({ side: 'in', type: 'data', id: p.id, label: p.name, hint: PARAM_TYPE_NAME[p.type], list: isListShape(p.type), terminal: p.type === 'terminal', shape: p.type, dy: top + (i + 1) * 28 })),
    ...outputs.map((p, i): Pin => ({ side: 'out', type: 'data', id: p.id, label: p.name, hint: PARAM_TYPE_NAME[p.type], list: isListShape(p.type), terminal: p.type === 'terminal', shape: p.type, dy: top + (i + 1) * 28 }))
  ]
  return { pins, width: n.kind === 'template' ? 360 : 260, height }
}
const NODE_KINDS_UI = Object.keys(KIND_LABEL) as NodeKind[]
type Pt = { x: number; y: number }
const toRendered = (c: Core, m: Pt): Pt => ({ x: m.x * c.zoom() + c.pan().x, y: m.y * c.zoom() + c.pan().y })
/** 노드의 출력 핀: 기본 출력(데이터 노드는 글, 실행 노드는 ▶), pin이 'data'면 실행 노드의 데이터 출력 */
const outPin = (node: NodeSingular, pin?: OutPin) => {
  const outs = (node.data('pins') as Pin[] ?? pinsOf(node.data('kind'))).filter((p) => p.side === 'out')
  return (pin ? outs.find((p) => pin === 'data' ? p.type === 'data' : p.id === pin) : outs.find((p) => p.type === 'exec') ?? outs[0]) ?? { dy: 0 }
}
/** 선이 나오는 출력 핀의 위치 (노드 가운데 기준) */
function sourceOffset(e: cytoscape.EdgeSingular): Pt {
  const s = e.source()
  return { x: s.width() / 2 + 2, y: outPin(s, e.data('fromPort') ?? e.data('pin')).dy }
}
/** 선이 들어가는 입력 핀의 위치. 끌고 있는 동안의 임시 끝점(커서)이면 null */
function targetOffset(e: cytoscape.EdgeSingular): Pt | null {
  const t = e.target()
  const kind = t.data('kind') as NodeKind | undefined
  if (!kind) return null
  const fromData = isData({ kind: e.source().data('kind') }) || e.data('pin') === 'data'
  const pins = t.data('pins') as Pin[] | undefined
  const pin = pins?.find((p) => p.side === 'in' && (e.data('toPort') ? p.id === e.data('toPort') : p.type === (fromData ? 'data' : 'exec')))
  return { x: -t.width() / 2 - 2, y: pin?.dy ?? (isData({ kind }) ? 0 : fromData ? DATA_DY : EXEC_DY) }
}
/**
 * 핀에서 가로로 나와 가로로 들어가는 베지어 곡선. 조절점 둘(출력 핀 오른쪽, 입력 핀 왼쪽)을
 * cytoscape unbundled-bezier 형식(양 끝을 잇는 선 위의 비율과 그 선에서의 수직 거리)으로 바꾼다.
 */
function bezierCtrl(e: cytoscape.EdgeSingular): { w: number[]; d: number[] } {
  const sp = e.source().position()
  const tp = e.target().position()
  const so = sourceOffset(e)
  const to = targetOffset(e) ?? { x: 0, y: 0 }
  const a = { x: sp.x + so.x, y: sp.y + so.y }
  const b = { x: tp.x + to.x, y: tp.y + to.y }
  const dx = b.x - a.x
  const dy = b.y - a.y
  const l2 = Math.max(dx * dx + dy * dy, 1)
  const l = Math.sqrt(l2)
  const k = Math.min(Math.max(Math.abs(dx) * 0.5, 40), 240)
  const ctrl = [{ x: a.x + k, y: a.y }, { x: b.x - k, y: b.y }]
  return {
    w: ctrl.map((c) => ((c.x - a.x) * dx + (c.y - a.y) * dy) / l2),
    d: ctrl.map((c) => ((c.x - a.x) * -dy + (c.y - a.y) * dx) / l)
  }
}
function pinSvg(p: Pin, execColor: string, bg: string): string {
  const color = pinColor(p, execColor)
  const fill = p.side === 'out' ? color : bg
  // 리스트: 블루프린트의 배열 핀처럼 작은 칸 아홉 개 (입력은 가운데 칸만 비운다)
  const grid = () =>
    [0, 1, 2]
      .flatMap((r) => [0, 1, 2].map((c) => [r, c]))
      .map(([r, c]) => `<rect x="${1 + c * 4.3}" y="${1 + r * 4.3}" width="3.4" height="3.4" fill="${p.side === 'in' && r === 1 && c === 1 ? bg : color}"/>`)
      .join('')
  const shape =
    p.type === 'exec'
      ? `<polygon points="2,2 8,2 13,7 8,12 2,12" fill="${fill}" stroke="${color}" stroke-width="1.6" stroke-linejoin="round"/>`
      : p.list
        ? grid()
        : `<circle cx="7" cy="7" r="5" fill="${fill}" stroke="${color}" stroke-width="1.8"/>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14">${shape}</svg>`)}`
}
/** 종류마다 핀을 배경 그림으로 그리는 스타일 */
function pinStyle(pins: Pin[], execColor: string, bg: string) {
  const each = <T,>(f: (p: Pin) => T) => pins.map(f)
  return {
    'background-image': each((p) => pinSvg(p, execColor, bg)),
    'background-width': each(() => `${PIN}px`),
    'background-height': each(() => `${PIN}px`),
    'background-position-x': each((p) => (p.side === 'out' ? '100%' : '0%')),
    'background-position-y': each(() => '50%'),
    'background-offset-x': each((p) => (p.side === 'out' ? PIN / 2 : -PIN / 2)),
    'background-offset-y': each((p) => p.dy),
    'background-clip': each(() => 'none'),
    'background-image-containment': each(() => 'over'),
    'background-image-opacity': each(() => 1)
  }
}

/** 그래프 노드의 색. 노드 몸통은 패널 색, 종류 색은 머리 띠·아이콘·핀에만 쓴다 */
type CardTheme = { panel: string; text: string; muted: string; exec: string; accent: string; ok: string; bad: string; band: number }
const cardTheme = (dark: boolean): CardTheme => dark
  ? { panel: '#1b1f27', text: '#eef0f3', muted: '#9aa1ad', exec: '#dfe3ea', accent: '#3fbfae', ok: '#8fbf6a', bad: '#ef6b6b', band: 0.22 }
  : { panel: '#ffffff', text: '#1c2230', muted: '#6a7181', exec: '#3d4454', accent: '#0b7a70', ok: '#3f7a1f', bad: '#c53030', band: 0.14 }
/** 노드 머리 띠의 높이와 모서리 반지름 */
const CARD_HEAD = 30
const CARD_RADIUS = 8
const GLYPH = {
  agent: 'M5 7l5 5-5 5M12 17h7',
  play: 'M7 5l12 7-12 7z',
  boundary: 'M3 12h11M10 8l4 4-4 4M15 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4',
  template: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5',
  loop: 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3',
  branch: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9',
  logic: 'M5 9h14M5 15h14',
  number: 'M4 9h16M4 15h16M10 3L8 21M16 3l-2 18',
  print: 'M4 5h16v11H8l-4 4z',
  check: 'M5 12l5 5L20 7',
  terminal: 'M4 5h16v14H4zM8 10l3 2-3 2M13 15h4',
  text: 'M4 6h16M4 12h16M4 18h10',
  list: 'M9 6h11M9 12h11M9 18h11M4 6h1M4 12h1M4 18h1',
  task: 'M4 4h16v16H4zM8 12l3 3 5-6',
  skill: 'M12 3v6M12 15v6M3 12h6M15 12h6',
  doc: 'M6 3h9l4 4v14H6zM14 3v5h5'
}
const glyphOf = (kind: NodeKind): string => {
  if (kind === 'claude' || kind === 'codex' || kind === 'shell') return GLYPH.agent
  if (kind === 'start') return GLYPH.play
  if (kind === 'function-input' || kind === 'function-output') return GLYPH.boundary
  if (kind === 'template') return GLYPH.template
  if (kind === 'foreach') return GLYPH.loop
  if (kind === 'if') return GLYPH.branch
  if (kind === 'compare' || kind === 'and' || kind === 'or' || kind === 'not' || kind === 'boolean') return GLYPH.logic
  if (kind === 'number') return GLYPH.number
  if (kind === 'print') return GLYPH.print
  if (kind === 'complete') return GLYPH.check
  if (kind === 'terminal') return GLYPH.terminal
  if (kind === 'list' || kind === 'item') return GLYPH.list
  if (kind === 'task') return GLYPH.task
  if (kind === 'skill') return GLYPH.skill
  if (kind === 'spec' || kind === 'feature' || kind === 'ac' || kind === 'design') return GLYPH.doc
  return GLYPH.text
}
const STATUS_TAG: Record<string, string> = { running: '실행 중', starting: '여는 중', done: '완료', failed: '실패', skipped: '건너뜀' }
const xml = (text: string) => text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch]!)
/** 글자 폭 어림 (한글은 영문보다 넓다) */
const textWidth = (s: string, size: number) => [...s].reduce((w, ch) => w + (/[ㄱ-힝]/.test(ch) ? size : size * 0.58), 0)
const fit = (s: string, size: number, max: number) => {
  const line = s.trim().split('\n')[0] ?? ''
  if (textWidth(line, size) <= max) return line
  let out = ''
  for (const ch of line) { if (textWidth(`${out}${ch}…`, size) > max) break; out += ch }
  return `${out}…`
}
const FONT = `font-family="Pretendard Variable, Pretendard, Malgun Gothic, sans-serif"`

/** 노드의 이름, 오른쪽 위 꼬리표, 본문 한 줄 */
type NodeText = { title: string; tag: string; body: string }

/**
 * 블루프린트 노드 카드. 몸통은 패널 색이고, 머리 띠에 종류 색 아이콘·이름·종류(또는 실행 상태)를 둔다.
 * 함수형 노드는 핀마다 이름과 타입을 적고, 단순 노드는 본문 한 줄을 적는다. 데이터 노드는 머리 띠 없이 옅은 종류 색 바탕이다.
 */
function cardStyle(n: PipeNode, env: Env, text: NodeText, status: string | undefined, theme: CardTheme) {
  const port = isPortNode(n)
  const data = isData(n)
  const start = n.kind === 'start'
  const { pins, width, height } = port
    ? functionGeometry(n, env)
    : { pins: pinsOf(n.kind), width: start ? 110 : data ? DATA_W : EXEC_W, height: start ? 40 : data ? DATA_H : EXEC_H }
  const color = KIND_COLOR[n.kind]
  const stateTag = status ? STATUS_TAG[status] : undefined
  // 시작 노드는 좁아서 상태 글자 없이 점만 찍는다
  const tag = start ? '' : (stateTag ?? text.tag)
  const tagColor = status === 'done' ? theme.ok : status === 'failed' ? theme.bad : status === 'running' || status === 'starting' ? theme.accent : status === 'skipped' ? theme.muted : color
  const head = data ? 22 : start ? height : CARD_HEAD
  const iconY = data ? 8 : (head - 18) / 2
  const iconSize = data ? 16 : 18
  const icon = `<rect x="10" y="${iconY}" width="${iconSize}" height="${iconSize}" rx="5" fill="${color}"/><g transform="translate(${10 + iconSize * 0.18} ${iconY + iconSize * 0.18}) scale(${(iconSize * 0.64) / 24})" fill="none" stroke="#fff" stroke-width="${24 / (iconSize * 0.64) * 1.6}" stroke-linecap="round" stroke-linejoin="round"><path d="${glyphOf(n.kind)}"/></g>`
  const tagSize = 10.5
  const tagW = tag ? textWidth(tag, tagSize) + (stateTag ? 12 : 0) : 0
  const titleX = 10 + iconSize + 8
  const titleY = data ? 21 : head / 2 + 4.5
  const titleMax = width - titleX - (tag ? tagW + 18 : start && stateTag ? 22 : 10)
  const title = `<text x="${titleX}" y="${titleY}" ${FONT} font-size="12.5" font-weight="600" fill="${theme.text}">${xml(fit(text.title, 12.5, titleMax))}</text>`
  const tagSvg = tag
    ? `${stateTag ? `<circle cx="${width - 10 - tagW + 3}" cy="${titleY - 3.5}" r="3" fill="${tagColor}"/>` : ''}<text x="${width - 10}" y="${titleY}" text-anchor="end" ${FONT} font-size="${tagSize}" font-weight="500" fill="${tagColor}">${xml(tag)}</text>`
    : start && stateTag ? `<circle cx="${width - 13}" cy="${titleY - 3.5}" r="3.5" fill="${tagColor}"/>` : ''
  const band = data
    ? `<rect x="0" y="0" width="${width}" height="${height}" fill="${color}" fill-opacity="${theme.band * 0.5}"/>`
    : `<path d="M0 ${CARD_RADIUS} Q0 0 ${CARD_RADIUS} 0 H${width - CARD_RADIUS} Q${width} 0 ${width} ${CARD_RADIUS} V${head} H0 Z" fill="${color}" fill-opacity="${theme.band}"/>${start ? '' : `<path d="M0 ${head - 0.5}H${width}" stroke="${color}" stroke-opacity=".35"/>`}`
  const pinLabels = port
    ? pins.map((p) => {
        const x = p.side === 'in' ? 14 : width - 14
        const y = height / 2 + p.dy + 4
        const max = width / 2 - 20
        const name = fit(p.label ?? '', 12, max - (p.hint ? textWidth(p.hint, 10.5) + 6 : 0))
        const fill = p.type === 'exec' ? theme.muted : pinColor(p, theme.exec)
        const hint = p.hint ? `<tspan fill="${theme.muted}" font-size="10.5" dx="6">${xml(p.hint)}</tspan>` : ''
        return p.side === 'in'
          ? `<text x="${x}" y="${y}" ${FONT} font-size="12" fill="${fill}">${xml(name)}${hint}</text>`
          : `<text x="${x}" y="${y}" text-anchor="end" ${FONT} font-size="12" fill="${fill}">${xml(name)}${hint}</text>`
      }).join('')
    : ''
  const bodyY = data ? 39 : height / 2 + DATA_DY + 4
  const body = !port && !start && text.body
    ? `<text x="${data ? 12 : 14}" y="${bodyY}" ${FONT} font-size="11.5" fill="${theme.muted}">${xml(fit(text.body, 11.5, width - 26))}</text>`
    : ''
  const svg = `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${band}${icon}${title}${tagSvg}${pinLabels}${body}</svg>`)}`
  const style = pinStyle(pins, theme.exec, theme.panel)
  return {
    width, height, label: '', ...style,
    'background-image': [svg, ...style['background-image']],
    'background-width': [`${width}px`, ...style['background-width']],
    'background-height': [`${height}px`, ...style['background-height']],
    'background-position-x': ['50%', ...style['background-position-x']],
    'background-position-y': ['50%', ...style['background-position-y']],
    'background-offset-x': [0, ...style['background-offset-x']],
    'background-offset-y': [0, ...style['background-offset-y']],
    'background-clip': ['node', ...style['background-clip']],
    'background-image-containment': ['inside', ...style['background-image-containment']],
    'background-image-opacity': [1, ...style['background-image-opacity']]
  }
}

const nodeRuns = (run: RunState | undefined, id: string) => run ? Object.entries(run.nodes).filter(([key, state]) => state.sourceIds ? state.sourceIds.includes(id) : key === id || key.startsWith(`${id}${TEMPLATE_SEP}`)) : []

/** 함수 호출·반복 노드와 반복 본문은 원본 노드에 각 실행의 상태를 모아 보여준다 */
function nodeStatus(run: RunState | undefined, id: string): string | undefined {
  if (!run) return undefined
  if (run.nodes[id]) return run.nodes[id].status
  const inner = nodeRuns(run, id).map(([, v]) => v.status)
  if (!inner.length) return undefined
  for (const s of ['failed', 'running', 'starting'] as const) if (inner.includes(s)) return s
  if (inner.some((s) => s === 'done') && inner.every((s) => s === 'done' || s === 'skipped')) return 'done'
  if (inner.every((s) => s === 'skipped')) return 'skipped'
  return inner.some((s) => s === 'done') ? 'running' : 'waiting'
}

/** 실행 ID별 상태를 유지한다. 같은 그래프의 병렬 실행끼리 덮어쓰지 않는다. */
function useRuns(): Map<string, RunState> {
  const [runs, setRuns] = useState(new Map<string, RunState>())
  useEffect(() => {
    let alive = true
    void api.pipelineRuns().then((list) => { if (alive) setRuns((current) => new Map([...list.map((r): [string, RunState] => [r.runId, r]), ...current])) }).catch(errorToast)
    const off = on('pipeline-state', (r: RunState) => {
      setRuns((m) => {
        const all = [...new Map(m).set(r.runId, r).values()]
        const kept = [...all.filter((run) => run.status === 'running'), ...all.filter((run) => run.status !== 'running').sort((a, b) => (b.finished ?? b.started).localeCompare(a.finished ?? a.started)).slice(0, 20)]
        return new Map(kept.map((run) => [run.runId, run]))
      })
    })
    return () => { alive = false; off() }
  }, [])
  return runs
}

/** IN-F11~F13: 터미널 작업을 노드로 잇는 작업 그래프 (블루프린트처럼 실행 선과 데이터 선). */
export default function PipelineEditor({ tabs, onShowTerminal }: { tabs: TerminalInfo[]; onShowTerminal: (termId: string) => void }) {
  const automation = useAutomation()
  const root = useRef<HTMLDivElement>(null)
  const [selectedRun, setSelectedRun] = useState('')
  const layout = usePipelineLayout()
  const [list, setList] = useState<Pipeline[] | null>(null)
  const [listError, setListError] = useState('')
  const listRequest = useRef(0)
  const [tasks, setTasks] = useState<Task[]>([])
  const [skills, setSkills] = useState<SkillItem[]>([])
  const [editingSkill, setEditingSkill] = useState<SkillItem | 'new' | null>(null)
  const [skillQuery, setSkillQuery] = useState('')
  const [dropTarget, setDropTarget] = useState<{ id: string; position: 'before' | 'after' } | null>(null)
  const dragged = useRef<string | null>(null), reordering = useRef(false)
  const [specs, setSpecs] = useState<Spec[]>([])
  const [designs, setDesigns] = useState<Design[]>([])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [sel, setSel] = useState<Sel>(null)
  const [connectFrom, setConnectFrom] = useState<string | null>(null)
  const runs = useRuns()
  const graphRuns = [...runs.values()].filter((r) => r.pipelineId === draft?.id).reverse()
  const run = graphRuns.find((r) => r.runId === selectedRun) ?? graphRuns[0]
  // 실행은 시작 당시의 복사본을 사용하므로 정의 편집과 다음 실행을 막지 않는다.

  const toDraft = (p: Pipeline): Draft => ({ id: p.id, title: p.title, template: p.template, nodes: p.nodes, edges: p.edges })
  const reload = async (pick?: string) => {
    const request = ++listRequest.current
    setListError('')
    try {
      const all = await api.listPipelines()
      if (request !== listRequest.current) return
      setList(all)
      setDraft((current) => {
        const p = all.find((x) => x.id === (pick ?? current?.id)) ?? all[0]
        if (!p) return null
        return !pick && current?.id === p.id ? current : toDraft(p)
      })
    } catch (error) {
      if (request === listRequest.current) setListError(error instanceof Error ? error.message : String(error))
    }
  }
  useEffect(() => {
    let alive = true
    const loadSkills = () => { void api.listSkills().then((items) => { if (alive) setSkills(items) }).catch(errorToast) }
    const load = () => {
      // 그래프 목록은 참조 자료의 조회 지연·실패와 관계없이 표시한다.
      void reload()
      void api.listTasks().then((items) => { if (alive) setTasks(items) }).catch(errorToast)
      void api.listSpecs().then((items) => { if (alive) setSpecs(items) }).catch(() => {})
      void api.listDesigns().then((items) => { if (alive) setDesigns(items) }).catch(() => {})
      loadSkills()
    }
    load()
    // 외부에서 저장한 그래프도 반영하되 현재 선택과 편집 중인 내용은 유지한다.
    const off = on('files-changed', load)
    const offSkills = on('skills-changed', loadSkills)
    return () => { alive = false; listRequest.current++; off(); offSkills() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 고칠 때마다 잠시 뒤 저장한다
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dirty = useRef(false)
  const update = (fn: (d: Draft) => Draft) => {
    setDraft((d) => {
      if (!d) return d
      const next = fn(d)
      dirty.current = true
      if (saveTimer.current) clearTimeout(saveTimer.current)
      saveTimer.current = setTimeout(() => void flush(next), 500)
      return next
    })
  }
  const flush = async (d: Draft) => {
    if (!dirty.current) return
    dirty.current = false
    try {
      const saved = await api.savePipeline(d)
      setList((l) => (l ? l.map((x) => (x.id === saved.id ? saved : x)) : l))
    } catch (e) {
      errorToast(e)
    }
  }
  const switchTo = async (id: string) => {
    if (draft) await flush(draft)
    const p = list?.find((x) => x.id === id)
    if (p) setDraft(toDraft(p))
    setSel(null)
    setConnectFrom(null)
  }
  const reorder = async (id: string, targetId: string, position: 'before' | 'after') => {
    if (reordering.current) return
    reordering.current = true
    try {
      if (draft) await flush(draft)
      setList(await api.reorderPipeline(id, targetId, position))
    } catch (e) { errorToast(e) }
    finally { reordering.current = false }
  }
  const dropAt = (event: DragEvent<HTMLElement>, target: Pipeline) => {
    const source = list?.find((p) => p.id === dragged.current)
    if (reordering.current || !source || source.id === target.id || !!source.template !== !!target.template) return null
    const rect = event.currentTarget.getBoundingClientRect()
    return { id: target.id, position: event.clientY < rect.top + rect.height / 2 ? 'before' as const : 'after' as const }
  }
  const graphItem = (p: Pipeline, group: Pipeline[]) => <button type="button" key={p.id} data-pipeline-id={p.id} className={`tree-item pipe-order-item ${draft?.id === p.id ? 'on' : ''}${dropTarget?.id === p.id ? ` drop-${dropTarget.position}` : ''}`} draggable
    title="끌어서 순서를 바꾸거나 Alt+↑/↓로 이동" onClick={() => void switchTo(p.id)}
    onDragStart={(event) => { if (reordering.current) { event.preventDefault(); return }; dragged.current = p.id; event.dataTransfer.setData('application/x-orbit-pipeline', p.id); event.dataTransfer.effectAllowed = 'move' }}
    onDragEnd={() => { dragged.current = null; setDropTarget(null) }}
    onDragOver={(event) => { const target = dropAt(event, p); setDropTarget(target); if (target) { event.preventDefault(); event.dataTransfer.dropEffect = 'move' } }}
    onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropTarget(null) }}
    onDrop={(event) => { const id = dragged.current, target = dropAt(event, p); dragged.current = null; setDropTarget(null); if (id && target) { event.preventDefault(); void reorder(id, target.id, target.position) } }}
    onKeyDown={(event) => { if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return; event.preventDefault(); const up = event.key === 'ArrowUp', target = group[group.indexOf(p) + (up ? -1 : 1)]; if (target) void reorder(p.id, target.id, up ? 'before' : 'after') }}>
    <span className="pipe-grip" aria-hidden="true">⠿</span><span>{p.title}</span>{[...runs.values()].some((r) => r.pipelineId === p.id && r.status === 'running') && <span title="실행 중"> ⟳</span>}
  </button>

  const create = async (template: boolean) => {
    try {
      if (draft) await flush(draft)
      const nodes: PipeNode[] = template ? [
        { id: newNodeId(), name: '함수 Input', kind: 'function-input', text: '', terminal: 'new', x: 0, y: 0, params: [{ id: newNodeId(), name: '입력', type: 'single' }] },
        { id: newNodeId(), name: '함수 Output', kind: 'function-output', text: '', terminal: 'new', x: 500, y: 0, params: [{ id: newNodeId(), name: '결과', type: 'single' }] }
      ] : [
        { id: newNodeId(), name: 'Input', kind: 'function-input', text: '', terminal: 'new', x: 0, y: 0, params: [{ id: newNodeId(), name: 'target', type: 'task' }] },
        { id: newNodeId(), name: 'Output', kind: 'function-output', text: '', terminal: 'new', x: 600, y: 0, params: [] }
      ]
      const p = await api.savePipeline({ title: template ? '새 함수' : '새 작업 그래프', template, nodes, edges: [{ from: nodes[0].id, to: nodes[1].id }] })
      await reload(p.id)
    } catch (e) {
      errorToast(e)
    }
  }
  const remove = async () => {
    if (!draft) return
    try {
      if (!await api.confirmAction(`"${draft.title}"을(를) 지울까요?`)) return
      if (saveTimer.current) clearTimeout(saveTimer.current)
      dirty.current = false
      await api.deletePipeline(draft.id)
      setDraft(null)
      await reload()
    } catch (e) {
      errorToast(e)
    }
  }

  /** 새 노드의 이름: 노드 종류 이름, 이미 있으면 뒤에 숫자 */
  const freshName = (d: Draft, kind: NodeKind) => uniqueName(KIND_LABEL[kind], d.nodes.map(nodeName))
  /** after: 그 노드의 출력(pin)에 이어 붙인다. */
  const addNode = (kind: NodeKind, extra: Partial<PipeNode> = {}, after?: PipeNode, link = true, pin?: OutPin) => {
    if (!draft) return
    const id = newNodeId()
    const last = draft.nodes[draft.nodes.length - 1]
    const step = isAgent({ kind }) || (after && isAgent(after)) ? 380 : 260
    const node: PipeNode = {
      id,
      name: freshName(draft, kind),
      kind,
      text: kind === 'boolean' || kind === 'number' ? defaultValue(kind) : '',
      ...(kind === 'schema' ? { fields: defaultOutputFields() } : {}),
      // 같은 종류의 에이전트 뒤에 붙이면 대화 맥락을 잇는 쪽이 자연스럽다
      terminal: after && after.kind === kind && (kind === 'claude' || kind === 'codex') ? 'continue' : 'new',
      // 데이터 노드는 위쪽에, 실행 노드는 오른쪽으로 이어서 놓는다
      x: after?.x !== undefined ? after.x + step : (last?.x ?? 0) + (isData({ kind }) ? 0 : step),
      y: after?.y ?? (last?.y ?? 120) + (isData({ kind }) ? -110 : 0),
      ...extra
    }
    const graph = { ...draft, nodes: [...draft.nodes, node] }
    const edge = after && link ? withInputPort(graph, edgeOf(after.id, id, pin), env) : undefined
    const why = edge && edgeProblem(graph, edge.from, edge.to, edge.pin, env, edge)
    if (why) return toast(why, 'error')
    update((d) => ({ ...d, nodes: [...d.nodes, node], edges: edge ? [...d.edges, edge] : d.edges }))
    setSel({ node: id })
  }
  /** 데이터 노드의 안쪽 값(명세의 기능, 기능의 수용 기준, 리스트의 항목)을 새 데이터 노드로 꺼낸다 */
  const extract = (from: PipeNode, v: InnerValue, at?: Pt) => {
    // 패널에서 꺼낼 때는 같은 종류가 겹치지 않게 아래로 쌓는다
    const i = draft?.nodes.filter((n) => n.kind === v.kind).length ?? 0
    addNode(v.kind, { ...innerExtra(v), name: uniqueName(v.label, draft?.nodes.map(nodeName) ?? []), ...(at ?? { x: (from.x ?? 0) + 350, y: (from.y ?? 0) + 60 * i }) }, from, true, isAgent(from) ? AGENT_PORT.output : undefined)
  }
  /** 이름 바꾸기. 겹치면 뒤에 숫자를 붙인다 */
  const rename = (id: string, want: string) => {
    if (!draft) return
    const others = draft.nodes.filter((n) => n.id !== id).map(nodeName)
    const name = uniqueName(want.trim() || KIND_LABEL[draft.nodes.find((n) => n.id === id)?.kind ?? 'text'], others)
    if (name !== want.trim() && want.trim()) toast(`"${want.trim()}"은(는) 이미 있는 이름이라 "${name}"(으)로 붙였습니다`)
    patchNode(id, { name })
  }
  const patchNode = (id: string, patch: Partial<PipeNode>) => update((d) => {
    const removed = new Set((d.nodes.find((n) => n.id === id)?.params ?? []).filter((p) => patch.params && !patch.params.some((v) => v.id === p.id)).map((p) => p.id))
    return {
      ...d,
      nodes: (patch.peers ? withMessagePeers(d.nodes, id, patch.peers) : d.nodes).map((n) => n.id === id ? { ...n, ...patch } : n),
      edges: d.edges.filter((e) => !(e.from === id && removed.has(e.fromPort ?? '')) && !(e.to === id && removed.has(e.toPort ?? '')))
    }
  })
  const nm = (id: string) => nodeName(draft?.nodes.find((n) => n.id === id) ?? { id })
  const removeNode = (id: string) => {
    if (draft?.nodes.some((n) => n.id === id && isFunctionBoundary(n))) return toast('함수 Input·Output은 고정 노드입니다')
    update((d) => ({ ...d, nodes: d.nodes.filter((n) => n.id !== id).map((n) => n.peers ? { ...n, peers: n.peers.filter((peer) => peer !== id) } : n), edges: d.edges.filter((e) => e.from !== id && e.to !== id) }))
    setSel(null)
  }
  const canConnect = (d: Draft, from: string, to: string, pin?: OutPin, toPort?: string) => {
    const edge = withInputPort(d, edgeOf(from, to, pin, toPort), env)
    return !edgeProblem(d, from, to, edge.pin, env, edge) && !d.edges.some((e) => sameEdge(e, edge))
  }
  const connect = (from: string, to: string, pin?: OutPin, toPort?: string) => {
    if (!draft) return
    const edge = withInputPort(draft, edgeOf(from, to, pin, toPort), env)
    const why = edgeProblem(draft, from, to, edge.pin, env, edge)
    if (why) return toast(why, 'error')
    if (draft.edges.some((e) => sameEdge(e, edge))) return
    update((d) => ({ ...d, edges: [...d.edges, edge] }))
  }
  // 우클릭(또는 핀을 빈 곳에 놓기)으로 연 노드 검색 메뉴
  const [menu, setMenu] = useState<{ at: { x: number; y: number }; pos: { x: number; y: number }; from?: string; pin?: OutPin } | null>(null)
  const addFromMenu = (item: MenuItem) => {
    if (!menu || !draft) return
    const from = menu.from ? draft.nodes.find((n) => n.id === menu.from) : undefined
    // 노드 가운데가 아니라 왼쪽 입력 핀이 놓은 자리에 오도록
    const w = item.kind === 'template' ? 360 : item.kind === 'foreach' || isAgent({ kind: item.kind }) ? 300 : item.kind === 'add' ? 260 : isData({ kind: item.kind }) ? DATA_W : EXEC_W
    addNode(item.kind, { ...item.extra, x: Math.round(menu.pos.x + (from ? w / 2 : 0)), y: Math.round(menu.pos.y) }, from, true, menu.pin)
    setMenu(null)
  }
  const disconnect = (edge: PipeEdge) => {
    update((d) => ({ ...d, edges: d.edges.filter((e) => !sameEdge(e, edge)) }))
    setSel(null)
  }

  const start = async (schedule = false) => {
    if (!draft) return
    if (saveTimer.current) clearTimeout(saveTimer.current)
    dirty.current = true
    await flush(draft)
    try {
      if (schedule) automation.schedule(undefined, draft.id)
      else automation.open([], draft.id)
    } catch (e) {
      errorToast(e)
    }
  }

  // 지금 고치는 그래프는 저장 전이라도 지금 내용으로 검사한다
  const env: Env = useMemo(
    () => ({ library: (list ?? []).map((p) => (draft && p.id === draft.id ? { ...p, ...draft } : p)), tasks, skills, specs, designs, terminals: tabs }),
    [list, draft, tasks, skills, specs, designs, tabs]
  )
  const problems = useMemo(() => (draft ? pipelineProblems(draft, env, { requireStart: !draft.template }) : []), [draft, env])
  // 시작 노드가 있을 때, 시작에서 닿지 않아 실행되지 않는 노드
  const unused = useMemo(() => {
    if (!draft?.nodes.some((n) => n.kind === 'start')) return []
    const live = liveNodes(draft)
    return draft.nodes.filter((n) => !live.has(n.id)).map(nodeName)
  }, [draft])
  /** 시작 노드를 맨 왼쪽에 두고, 앞 노드가 없는 실행 노드들에 잇는다 (예전에 만든 그래프용) */
  const addStart = () =>
    update((d) => {
      const id = newNodeId()
      const isExecEdge = (e: PipeEdge) => !isDataEdge(d, e)
      const roots = d.nodes.filter((n) => !isData(n) && !d.edges.some((e) => e.to === n.id && isExecEdge(e)))
      const minX = Math.min(0, ...d.nodes.map((n) => n.x ?? 0))
      const start: PipeNode = { id, name: freshName(d, 'start'), kind: 'start', text: '', terminal: 'new', x: minX - 260, y: roots[0]?.y ?? 0 }
      return { ...d, nodes: [...d.nodes, start], edges: [...d.edges, ...roots.map((r) => ({ from: id, to: r.id }))] }
    })
  /** "텍스트 1: ..." 처럼 노드 이름으로 시작하는 문제를 누르면 그 노드를 고른다 (긴 이름부터 맞춰 본다) */
  const focusProblem = (p: string) => {
    const hit = [...(draft?.nodes ?? [])]
      .sort((a, b) => nodeName(b).length - nodeName(a).length)
      .find((n) => p.startsWith(nodeName(n)) && /^[:\s/의]/.test(p.slice(nodeName(n).length)))
    if (hit) setSel({ node: hit.id })
  }
  const selNode = sel && 'node' in sel ? draft?.nodes.find((n) => n.id === sel.node) : undefined
  const selEdge = sel && 'edge' in sel ? sel.edge : undefined

  // Delete 키로 고른 노드·선을 지운다 (입력 중일 때는 제외)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Delete' || editingSkill || root.current?.closest('[hidden]')) return
      const t = e.target as HTMLElement
      if (t.closest('input, textarea, select')) return
      if (selNode) removeNode(selNode.id)
      else if (selEdge) disconnect(selEdge)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  if (!list) return <Empty>{listError ? <><p role="alert">저장된 그래프를 불러오지 못했습니다: {listError}</p><button onClick={() => void reload()}>다시 불러오기</button></> : '저장된 그래프를 불러오는 중…'}</Empty>
  const graphs = list.filter((p) => !p.template)
  const templates = list.filter((p) => p.template)
  const usableTemplates = templates.filter((t) => t.id !== draft?.id)
  return (
    <div className="pipe-layout" style={layout.style} ref={root}>
      <div className="pipe-list">
        {listError && <div className="small"><p role="alert">그래프 목록을 갱신하지 못했습니다: {listError}</p><button onClick={() => void reload()}>다시 불러오기</button></div>}
        <div className="pipe-list-head">
          작업 그래프
          <button className="ghost" title="새 작업 그래프" onClick={() => create(false)}>
            +
          </button>
        </div>
        {graphs.map((p) => graphItem(p, graphs))}
        <div className="pipe-list-head">
          함수
          <button className="ghost" title="새 함수" onClick={() => create(true)}>
            +
          </button>
        </div>
        {templates.length === 0 && <div className="small muted">입·출력 변수가 있는 함수를 만들어 다른 그래프에서 호출할 수 있습니다</div>}
        {templates.map((p) => graphItem(p, templates))}
        <div className="pipe-list-head">스킬<div className="row"><button className="ghost" title="스킬 새로고침" onClick={() => void api.listSkills().then(setSkills).catch(errorToast)}>↻</button><button className="ghost" title="새 스킬" onClick={() => setEditingSkill('new')}>+</button></div></div>
        <input type="search" aria-label="스킬 검색" placeholder="스킬 검색" value={skillQuery} onChange={(e) => setSkillQuery(e.target.value)} />
        {!skills.length && <div className="small muted">스킬을 만들고 String 출력으로 본문을 전달하세요.</div>}
        {skills.filter((s) => `${s.name} ${s.description} ${skillOrigin(s)} ${s.file.replace(/\\/g, '/')}`.toLocaleLowerCase().includes(skillQuery.trim().toLocaleLowerCase())).map((s) => <div className="pipe-skill-row" key={s.id}>
          <button className="tree-item" title={`${s.description || s.name}\n${s.file}`} onClick={() => setEditingSkill(s)}><span>{s.name}</span><small>{skillOrigin(s)}</small></button>
          <button className="ghost" disabled={!draft} aria-label={`${s.name} 노드 추가`} title="스킬 노드 추가" onClick={() => addNode('skill', { ref: s.id })}>+</button>
        </div>)}
      </div>
      {editingSkill && <SkillEditor skill={editingSkill === 'new' ? undefined : editingSkill} canAdd={!!draft} onClose={() => setEditingSkill(null)} onSaved={(skill, add) => {
        setSkills((all) => [...all.filter((s) => s.id !== skill.id), skill].sort((a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name)))
        setEditingSkill(null)
        if (add) addNode('skill', { ref: skill.id })
      }} />}

      <PaneDivider side="before" value={layout.sizes.list} min={140} max={480} initial={190} label="그래프 목록 너비" onChange={(size) => layout.resize('list', size)} />
      {!draft && <Empty>작업 그래프가 없습니다. 왼쪽 "+"로 만드세요.</Empty>}
      {draft && (
        <div className="pipe-main">
          <div className="row between" style={{ marginTop: 0 }}>
            <div className="row" style={{ margin: 0, flex: 1 }}>
              <input className="pipe-title" value={draft.title} onChange={(e) => update((d) => ({ ...d, title: e.target.value }))} />
              <label className="small">
                <input type="checkbox" checked={!!draft.template} disabled={!!draft.template} onChange={() => update((d) => ({ ...d, template: true, ...withFunctionBoundary(d, d.id) }))} /> 함수로 쓰기
              </label>
            </div>
            <div className="row" style={{ margin: 0 }}>
              {!draft.nodes.some((n) => n.kind === 'function-input') && <button onClick={() => update((d) => ({ ...d, ...withFunctionBoundary(d, d.id) }))}>외부 Input 추가</button>}
              {!!graphRuns.length && <><select aria-label="표시할 실행" value={run?.runId ?? ''} onChange={(e) => setSelectedRun(e.target.value)}>{graphRuns.map((r) => <option key={r.runId} value={r.runId}>{r.sources?.map((s) => s.title).join(', ') || r.title} ({RUN_LABEL[r.status]}, {new Date(r.started).toLocaleTimeString()})</option>)}</select><button onClick={() => run && automation.inspect(run.runId)}>실행 상세</button></>}
              <button className="ghost" title="패널 크기 초기화" onClick={layout.reset}>레이아웃 초기화</button>
                <button disabled={!!draft.template} onClick={() => void start(true)}>예약</button>
                <button className="primary" disabled={!!draft.template} title={draft.template ? '함수는 작업 그래프에서 호출해 실행합니다' : '입력과 실행 환경을 지정합니다'} onClick={() => void start()}>
                  ▶ 실행
                </button>
              <button className="ghost danger" onClick={remove}>
                삭제
              </button>
            </div>
          </div>
          <div className="pipe-palette">
            <span className="small muted">실행</span>
            <button disabled={!!draft.template || draft.nodes.some(isFunctionBoundary)} onClick={() => addNode('start')}>
              <span className="dot" style={{ background: KIND_COLOR.start }} /> 시작
            </button>
            {AGENT_KINDS.map((k) => (
              <button key={k} onClick={() => addNode(k)}>
                <span className={`dot ${k}`} /> {KIND_LABEL[k]}
              </button>
            ))}
            <select value="" disabled={!usableTemplates.length} onChange={(e) => e.target.value && addNode('template', { ref: e.target.value })}>
              <option value="">{usableTemplates.length ? '+ 함수 호출' : '함수 없음'}</option>
              {usableTemplates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
            </select>
            <button onClick={() => addNode('complete')}>
              할 일 완료
            </button>
            <span className="small muted">유틸리티</span>
            <button onClick={() => addNode('print')} title="실행 시 입력값을 출력 로그에 표시합니다">Print</button>
            <button onClick={() => addNode('foreach')} title="리스트를 한 항목씩 순서대로 처리합니다">For Each</button>
            <button onClick={() => addNode('if')} title="Bool 조건에 따라 True 또는 False 경로를 실행합니다">If</button>
            <select aria-label="비교 노드 추가" value="" onChange={(e) => e.target.value && addNode('compare', { operation: e.target.value as PipeNode['operation'] })}>
              <option value="">+ 비교</option>
              {Object.entries(COMPARE_OPS).map(([op, label]) => <option key={op} value={op}>{label}</option>)}
            </select>
            {(['and', 'or', 'not'] as const).map((kind) => <button key={kind} onClick={() => addNode(kind)}>{KIND_LABEL[kind]}</button>)}
            <span className="small muted" style={{ marginLeft: 8 }}>
              데이터
            </span>
            <button onClick={() => addNode('terminal')}>
              터미널
            </button>
            <button onClick={() => addNode('boolean')}>Bool</button>
            <button onClick={() => addNode('number')}>숫자</button>
            <button onClick={() => addNode('text')}>
              텍스트
            </button>
            <button onClick={() => addNode('add')} title="A 뒤에 B를 그대로 이어 붙입니다">텍스트 Add</button>
            <button onClick={() => addNode('list', { items: [''] })}>
              리스트
            </button>
            <button onClick={() => addNode('join')}>
              합치기
            </button>
            <button onClick={() => addNode('schema')}>출력 구조</button>
            <button onClick={() => addNode('dictionary', { text: '{}' })}>Dictionary</button>
            <select value="" onChange={(e) => e.target.value && addNode('task', { ref: e.target.value })}>
              <option value="">+ 할 일</option>
              {tasks
                .filter((t) => t.status === '대기' || t.status === '진행')
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.id} {t.title}
                  </option>
                ))}
            </select>
            <select value="" disabled={!skills.length} onChange={(e) => e.target.value && addNode('skill', { ref: e.target.value })}>
              <option value="">{skills.length ? '+ 스킬' : '스킬 없음'}</option>
              {skills.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({skillOrigin(s)})
                </option>
              ))}
            </select>
            <select value="" disabled={!specs.length} onChange={(e) => e.target.value && addNode('spec', { ref: e.target.value })}>
              <option value="">{specs.length ? '+ 기능 명세' : '기능 명세 없음'}</option>
              {specs.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
            <select value="" disabled={!designs.length} onChange={(e) => e.target.value && addNode('design', { ref: e.target.value })}>
              <option value="">{designs.length ? '+ 설계' : '설계 없음'}</option>
              {designs.map((d) => (
                <option key={d.id} value={d.id}>
                  {designLabel(d)}
                </option>
              ))}
            </select>
          </div>
          {run && (
            <div className="small">
              <Badge kind={run.status === 'done' ? 'pass' : run.status === 'failed' ? 'fail' : ''}>{RUN_LABEL[run.status]}</Badge>{' '}
              <span className="muted">
                {Object.values(run.nodes).filter((n) => n.status === 'done').length}/{Object.keys(run.nodes).length} 완료, {new Date(run.started).toLocaleTimeString()} 시작
              </span>
            </div>
          )}
          {problems.length > 0 && (
            <div className="banner warn pipe-problems">
              <div>
                <b>실행할 수 없는 이유</b>
                <ul>
                  {problems.map((p) => (
                    <li key={p} onClick={() => focusProblem(p)}>
                      {p}
                    </li>
                  ))}
                </ul>
              </div>
              {!draft.template && !draft.nodes.some((n) => n.kind === 'start' || n.kind === 'function-input') && <button onClick={addStart}>시작 노드 추가</button>}
            </div>
          )}
          {unused.length > 0 && <div className="small muted">시작에서 이어지지 않아 실행되지 않는 노드: {unused.join(', ')}</div>}
          <div className="pipe-body">
            <div className="pipe-workspace">
            <Canvas
              draft={draft}
              env={env}
              run={run}
              sel={sel}
              connectFrom={connectFrom}
              locked={false}
              canConnect={(a, b, pin, toPort) => canConnect(draft, a, b, pin, toPort)}
              onConnect={connect}
              onTapNode={(id) => {
                if (connectFrom) {
                  connect(connectFrom, id)
                  setConnectFrom(null)
                }
                setSel({ node: id })
              }}
              onOpenNode={(id) => {
                const n = draft.nodes.find((x) => x.id === id)
                if (n?.kind === 'template' && n.ref) void switchTo(n.ref)
              }}
              onTapEdge={(edge) => setSel({ edge })}
              onTapBackground={() => {
                setSel(null)
                setConnectFrom(null)
              }}
              onMoved={(id, x, y) => patchNode(id, { x, y })}
              onMenu={(at, pos, from, pin) => setMenu({ at, pos, from, pin })}
            >
              {menu && (
                <SearchMenu
                  at={menu.at}
                  items={menuItems(env, draft, menu.from, menu.pin)}
                  title={menu.from ? `${nm(menu.from)}에 이어 붙이거나 꺼낼 노드` : '노드 추가'}
                  onPick={addFromMenu}
                  onClose={() => setMenu(null)}
                />
              )}
            </Canvas>
            <PipelineOutput key={draft.id} run={run} nodes={draft.nodes} onSelect={(node) => setSel({ node })} height={layout.sizes.output} onResize={(size) => layout.resize('output', size)} />
            </div>
            <PaneDivider className="pipe-panel-divider" side="after" value={layout.sizes.panel} min={240} max={760} initial={340} label="속성 패널 너비" onChange={(size) => layout.resize('panel', size)} />
            <div className="pipe-panel">
              {connectFrom && <div className="banner warn small">{nm(connectFrom)}에서 이을 노드를 누르세요 (빈 곳을 누르면 취소)</div>}
              {!selNode && !selEdge && <Help empty={!draft.nodes.length} />}
              {selEdge && (
                <>
                  <h4>
                    {nm(selEdge.from)}에서 {nm(selEdge.to)}까지
                  </h4>
                  <div className="small muted">
                    {selEdge.pin === 'data'
                      ? `${nm(selEdge.from)}이(가) 끝난 뒤 그 출력을 ${nm(selEdge.to)}에 넘깁니다. ${nm(selEdge.from)}은(는) 실행 선으로 먼저 실행되어야 합니다.`
                      : isDataEdge(draft, selEdge)
                        ? `${nm(selEdge.from)}의 글을 ${nm(selEdge.to)}에 넘깁니다.`
                        : `${nm(selEdge.from)}이(가) 끝나면 ${nm(selEdge.to)}을(를) 실행합니다.`}
                  </div>
                  <button className="danger" onClick={() => disconnect(selEdge)}>
                    연결 끊기 (Delete)
                  </button>
                </>
              )}
              {selNode && (
                <NodePanel
                  node={selNode}
                  draft={draft}
                  env={env}
                  run={run}
                  tabs={tabs}
                  locked={false}
                  onPatch={(p) => patchNode(selNode.id, p)}
                  onRename={(name) => rename(selNode.id, name)}
                  onExtract={(v) => extract(selNode, v)}
                  onConnect={() => setConnectFrom(selNode.id)}
                  onAddAfter={(k) => addNode(k, {}, selNode)}
                  onRemove={() => removeNode(selNode.id)}
                  onOpenTemplate={(id) => void switchTo(id)}
                  onShowTerminal={onShowTerminal}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

interface MenuItem {
  key: string
  kind: NodeKind
  label: string
  group: string
  /** 검색어로 찾을 말 (한글·영문) */
  words: string
  extra?: Partial<PipeNode>
}

/** 꺼낸 안쪽 값으로 만드는 새 데이터 노드의 내용 */
const innerExtra = (v: InnerValue): Partial<PipeNode> => ({ ...(v.ref ? { ref: v.ref } : {}), ...(v.text !== undefined ? { text: v.text } : {}), ...(v.index !== undefined ? { index: v.index } : {}), ...(v.pointer !== undefined ? { pointer: v.pointer } : {}) })

const KIND_WORDS: Record<NodeKind, string> = {
  claude: 'claude code 클로드 에이전트 agent 프롬프트',
  codex: 'codex 코덱스 에이전트 agent openai',
  shell: 'shell 셸 쉘 터미널 명령 command cmd',
  template: 'function 함수 호출 template 템플릿 모듈 module',
  'function-input': '함수 입력 input',
  'function-output': '함수 출력 output',
  foreach: 'for foreach for each loop 반복 순회 유틸 리스트 배열 항목 인덱스',
  if: 'if branch 조건 분기 참 거짓 true false bool',
  print: 'print log debug 출력 로그 응답 중간값 디버그 프린트 표시',
  compare: 'compare 비교 계산 같음 다름 크다 작다 == != > >= < <=',
  and: 'and 논리 모두 참 &&', or: 'or 논리 하나라도 참 ||', not: 'not 논리 부정 반전 !',
  boolean: 'bool boolean 불리언 참 거짓 true false 변환', number: 'number 숫자 수 변환',
  item: '리스트 항목 array get index',
  complete: 'complete done 할일완료 완료 task',
  terminal: 'terminal 터미널 탭 세션 입력 input 기존 재사용',
  text: 'text 텍스트 글 문자열 string 단일',
  add: 'add text string 텍스트 문자열 더하기 이어붙이기 concat append +',
  list: 'list array 리스트 목록 배열 여러',
  schema: 'schema 구조화 출력 형식 필드 규칙 json',
  dictionary: 'dictionary dict object 객체 JSON 데이터 결과',
  property: 'property key path 필드 키 경로 JSON 꺼내기',
  join: 'join append 합치기 더하기 이어붙이기 concat',
  task: 'task todo 할일 할 일',
  start: 'start begin 시작 이벤트 event',
  skill: 'skill 스킬 claude 절차 규칙',
  spec: 'spec 기능명세 기능 명세 도메인 domain 명세서',
  feature: 'feature 기능',
  ac: 'ac 수용기준 수용 기준 acceptance',
  design: 'design 설계 공통설계 공통 설계 시스템 규칙 공통규칙'
}

/** 검색 메뉴에 보일 노드. 핀을 끌어 놓은 경우에는 그 핀에 이을 수 있는 것만 */
function menuItems(env: Env, draft: Draft, from?: string, pin?: OutPin): MenuItem[] {
  const base = (k: NodeKind, group: string): MenuItem => ({ key: k, kind: k, label: KIND_LABEL[k], group, words: KIND_WORDS[k] })
  const items: MenuItem[] = [
    ...(!draft.template ? [base('start', '실행')] : []),
    ...AGENT_KINDS.map((k) => base(k, '실행')),
    base('complete', '실행'),
    base('foreach', '유틸리티'),
    base('print', '유틸리티'),
    base('if', '유틸리티'),
    ...Object.entries(COMPARE_OPS).map(([op, label]): MenuItem => ({ ...base('compare', '비교'), key: `compare:${op}`, label, extra: { operation: op as PipeNode['operation'] } })),
    ...(['and', 'or', 'not'] as const).map((kind) => base(kind, '논리')),
    base('boolean', '데이터'), base('number', '데이터'),
    base('terminal', '데이터'),
    base('text', '데이터'),
    base('add', '데이터'),
    { ...base('schema', '데이터'), extra: { fields: defaultOutputFields() } },
    { ...base('dictionary', '데이터'), extra: { text: '{}' } },
    base('property', '데이터'),
    { ...base('list', '데이터'), extra: { items: [''] } },
    { ...base('item', '데이터'), extra: { index: 0 } },
    base('join', '데이터'),
    ...env.library
      .filter((p) => p.template && p.id !== draft.id)
      .map((p) => ({ key: `tpl:${p.id}`, kind: 'template' as NodeKind, label: p.title, group: '함수', words: `${KIND_WORDS.template} ${p.title}`, extra: { ref: p.id } })),
    ...env.tasks
      .filter(isOpenTask)
      .map((t) => ({ key: `task:${t.id}`, kind: 'task' as NodeKind, label: `${t.id} ${t.title}`, group: '할 일', words: `${KIND_WORDS.task} ${t.id} ${t.title}`, extra: { ref: t.id } })),
    ...env.skills.map((s) => ({
      key: `skill:${s.id}`,
      kind: 'skill' as NodeKind,
      label: `${s.name} (${skillOrigin(s)})`,
      group: '스킬',
      words: `${KIND_WORDS.skill} ${s.name} ${s.description} ${skillOrigin(s)} ${s.file}`,
      extra: { ref: s.id }
    })),
    ...env.specs.map((s) => ({ key: `spec:${s.id}`, kind: 'spec' as NodeKind, label: s.title, group: '기능 명세', words: `${KIND_WORDS.spec} ${s.title}`, extra: { ref: s.id } })),
    ...env.designs.map((d) => ({ key: `design:${d.id}`, kind: 'design' as NodeKind, label: designLabel(d), group: '설계', words: `${KIND_WORDS.design} ${d.title}`, extra: { ref: d.id } }))
  ]
  const src = from ? draft.nodes.find((n) => n.id === from) : undefined
  if (!src) return items
  // 데이터 출력을 빈 곳에 놓으면 그 노드가 가진 안쪽 값을 새 데이터 노드로 꺼낼 수 있다 (맨 위에)
  const values = (() => { try { return innerValues(src, env, draft) } catch { return [] } })()
  const inner: MenuItem[] = values.map((v, i) => ({
    key: `inner:${v.ref ?? i}`,
    kind: v.kind,
    label: v.label,
    group: `${nodeName(src)}에서 꺼내기`,
    words: `${KIND_WORDS[v.kind]} ${v.label}`,
    extra: innerExtra(v)
  }))
  // 실행 핀에서는 실행 노드만, 글 핀(데이터 노드·실행 노드의 데이터 출력)에서는 입력이 있는 노드만
  return [...inner, ...items].filter((item) => {
    const candidate: PipeNode = { id: '__candidate', kind: item.kind, text: '', terminal: 'new', ...item.extra }
    const graph = { ...draft, nodes: [...draft.nodes, candidate] }
    const edge = withInputPort(graph, edgeOf(src.id, candidate.id, pin), env)
    return !edgeProblem(graph, edge.from, edge.to, edge.pin, env, edge)
  })
}

/** 블루프린트처럼 우클릭한 자리에 뜨는 노드 검색 메뉴 */
function SearchMenu({ at, items, title, onPick, onClose }: { at: { x: number; y: number }; items: MenuItem[]; title: string; onPick: (i: MenuItem) => void; onClose: () => void }) {
  const [q, setQ] = useState('')
  const [cur, setCur] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const shown = items.filter((i) => words.every((w) => `${i.label} ${i.words}`.toLowerCase().includes(w)))
  useEffect(() => setCur(0), [q])
  useEffect(() => {
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && onClose()
    window.addEventListener('mousedown', away)
    return () => window.removeEventListener('mousedown', away)
  }, [onClose])
  // 메뉴가 떠 있는 동안 그래프 위에서 굴린 휠은 줌 대신 메뉴 목록을 스크롤한다 (줌 핸들러보다 먼저 받도록 window 캡처)
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      const list = box.current?.querySelector<HTMLElement>('.pipe-menu-list')
      const wrap = box.current?.parentElement
      if (!list || !wrap?.contains(e.target as Node)) return
      e.stopPropagation()
      if (list.contains(e.target as Node)) return
      e.preventDefault()
      list.scrollTop += e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1)
    }
    window.addEventListener('wheel', onWheel, { capture: true, passive: false })
    return () => window.removeEventListener('wheel', onWheel, { capture: true })
  }, [])
  useEffect(() => {
    box.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' })
  }, [cur])
  // 화면 밖으로 나가지 않게
  const parent = box.current?.parentElement
  const left = Math.min(at.x, (parent?.clientWidth ?? 9999) - 270)
  const top = Math.min(at.y, (parent?.clientHeight ?? 9999) - 330)
  let group = ''
  return (
    <div ref={box} className="pipe-menu" style={{ left: Math.max(4, left), top: Math.max(4, top) }}>
      <div className="small muted">{title}</div>
      <input
        autoFocus
        value={q}
        placeholder="검색 (예: 텍스트, claude, 리뷰)"
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') setCur((c) => Math.min(c + 1, shown.length - 1))
          else if (e.key === 'ArrowUp') setCur((c) => Math.max(c - 1, 0))
          else if (e.key === 'Enter' && shown[cur]) onPick(shown[cur])
          else if (e.key === 'Escape') onClose()
          else return
          e.preventDefault()
        }}
      />
      <div className="pipe-menu-list">
        {shown.length === 0 && <div className="small muted">찾는 노드가 없습니다</div>}
        {shown.map((i, idx) => {
          const head = i.group !== group ? (group = i.group) : null
          return (
            <div key={i.key}>
              {head && <div className="pipe-menu-group">{head}</div>}
              <div className={`pipe-menu-item ${idx === cur ? 'on' : ''}`} onMouseEnter={() => setCur(idx)} onMouseDown={(e) => (e.preventDefault(), onPick(i))}>
                <span className="pipe-menu-swatch" style={{ background: KIND_COLOR[i.kind] }} />
                {i.label}
                {i.group !== '실행' && i.group !== '데이터' && <span className="small muted"> {KIND_LABEL[i.kind]}</span>}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function Help({ empty }: { empty: boolean }) {
  return (
    <div className="small muted">
      {empty ? <p>빈 곳을 <b>우클릭</b>해 노드를 검색하거나 위의 버튼으로 첫 노드를 추가하세요.</p> : null}
      <p>
        <b>핀</b>: 왼쪽은 입력, 오른쪽은 출력입니다. 채워진 핀이 출력, 테두리만 있는 핀이 입력입니다.
      </p>
      <p>
        <b>▶ 실행 핀</b>(흰색)을 이으면 "앞 작업이 끝나면 다음 실행"입니다. 한 노드에서 여러 선이 나가면 동시에, 여러 선이 모이면 모두 끝난 뒤에 실행합니다.
      </p>
      <p>
        <b>● 글 핀</b>(보라색)은 글을 넘깁니다. 실행 노드의 아래쪽 글 입력으로 들어가면 프롬프트 뒤에 붙고, 함수의 변수 핀으로 들어가면 해당 인자로 전달됩니다. 텍스트 노드에 글이 들어오면 그 글을 그대로 내보냅니다. 할 일을 "할 일 완료"에 이으면 그 할 일을 완료합니다.
      </p>
      <p>
        <b>단일·리스트</b>: 데이터는 글 하나(● 단일)이거나 글 여러 개(▦ 리스트)입니다. 리스트 노드는 항목을 적거나 들어온 데이터를 항목으로 모읍니다. 리스트가 실행 노드에 들어가면 항목을 빈 줄로 이어 한 번에 붙이고, 합치기에 들어가면 항목마다 구분자로 잇습니다. 기능 명세 노드는 기능들의 리스트입니다.
      </p>
      <p>
        <b>셸의 데이터 출력</b>: 셸 노드 오른쪽 아래 ● 핀은 명령이 끝난 뒤의 출력을 넘깁니다. 출력을 받는 노드는 그 셸보다 실행 선으로 뒤에 있어야 합니다.
      </p>
      <p>
        <b>구조화된 출력</b>: Claude·Codex에서 출력 형식을 고르거나 출력 구조 노드를 연결해 필드 이름·타입·작성 규칙을 지정하세요. 응답을 Dictionary로 연결하면 결과를 펼쳐 보고 원하는 키·배열 인덱스를 JSON 필드 노드로 꺼낼 수 있습니다. 응답이 구조와 다르면 뒤 작업을 멈춥니다.
      </p>
      <p><b>Print</b>: 확인할 값을 데이터 핀에 연결하고 실행 선도 이으세요. 실행할 때의 값이 아래 출력 로그에 남고 다음 작업으로 이어집니다. 로그에서 노드를 선택하거나 내용을 복사할 수 있습니다.</p>
      <p>
        <b>잇기</b>: 오른쪽 출력 핀을 눌러 다른 노드까지 끌어 놓으세요. 빈 곳에 놓으면 이어 붙일 노드를 검색합니다. 선을 누르고 Delete로 끊습니다.
      </p>
      <p>
        <b>꺼내기</b>: 리스트·기능 명세·기능 노드의 데이터 출력 핀을 빈 곳에 놓거나, 오른쪽 패널에서 항목을 고르세요. 꺼낸 노드는 원본에 자동으로 연결됩니다. 리스트 항목은 인덱스로 원본의 현재 값을 읽습니다.
      </p>
      <p>
        <b>이름</b>: 노드를 누르고 오른쪽에서 이름을 바꿀 수 있습니다. 같은 이름은 둘 수 없어 겹치면 뒤에 숫자가 붙습니다.
      </p>
      <p>
        <b>For Each</b>: 리스트 입력을 연결하고 반복 본문 핀에 실행할 작업을 이으세요. 항목·인덱스 핀은 본문 안에서 사용합니다. 한 항목의 작업이 모두 끝나면 다음 항목을 처리하고, 빈 리스트이거나 모든 항목을 마치면 완료 핀으로 넘어갑니다.
      </p>
      <p>
        <b>함수</b>: 새 함수에는 고정된 Input·Output 노드가 있습니다. 각 노드에서 변수 이름과 타입을 정하고, 변수 핀으로 값을 연결하세요. 함수 호출 노드에도 같은 변수가 나타납니다. 함수를 고치면 호출하는 곳 모두 다음 실행부터 바뀝니다.
      </p>
    </div>
  )
}

/** 노드 이름. 입력을 마치면(Enter·포커스 이동) 바꾼다. Esc는 되돌린다 */
function NameField({ name, kind, disabled, onRename }: { name: string; kind: string; disabled: boolean; onRename: (name: string) => void }) {
  const [v, setV] = useState(name)
  useEffect(() => setV(name), [name])
  const commit = () => v !== name && onRename(v)
  return (
    <input
      className="pipe-node-name"
      value={v}
      disabled={disabled}
      placeholder={kind}
      title="노드 이름 (같은 그래프 안에서 겹칠 수 없습니다)"
      onChange={(e) => setV(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        if (e.key === 'Escape') setV(name)
      }}
    />
  )
}

type AgentSession = Awaited<ReturnType<typeof api.agentSessions>>[number]

/** DM-F02-AC4: 세션 불러오기. 로컬 세션의 열린 터미널을 재사용하고, 없으면 새 탭에서 이어 쓴다 */
function SessionField({ kind, value, disabled, onChange }: { kind: 'claude' | 'codex'; value?: string; disabled: boolean; onChange: (session?: string) => void }) {
  const [list, setList] = useState<AgentSession[] | null>(null)
  const load = () => {
    setList(null)
    api.agentSessions(kind).then(setList).catch((e) => {
      setList([])
      errorToast(e)
    })
  }
  useEffect(load, [kind])
  const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  const label = (s: AgentSession) => `${s.name || s.firstPrompt.split('\n')[0].slice(0, 60) || '(이름 없는 세션)'} (${when(s.updatedAt)}, 메시지 ${s.messages}개)`
  const missing = !!value && !!list && !list.some((s) => s.id === value)
  return (
    <div className="field">
      <label>세션 불러오기</label>
      <div className="row" style={{ margin: 0 }}>
        <select value={value ?? ''} disabled={disabled || !list} onChange={(e) => onChange(e.target.value || undefined)}>
          <option value="">새 세션으로 시작</option>
          {missing && <option value={value}>찾을 수 없는 세션</option>}
          {list?.map((s) => (
            <option key={s.id} value={s.id}>
              {label(s)}
            </option>
          ))}
        </select>
        <button disabled={!list} title="세션 목록을 다시 읽습니다" onClick={load}>
          새로고침
        </button>
      </div>
      <div className="small muted">
        {!list ? '세션을 읽는 중…' : value ? '이미 열린 세션은 기존 탭을 사용하고, 없으면 새 탭에서 이어서 실행합니다' : `이 프로젝트에 저장된 ${KIND_LABEL[kind]} 세션 ${list.length}개`}
      </div>
    </div>
  )
}

function FunctionParameters({ node, locked, onPatch }: { node: PipeNode; locked: boolean; onPatch: (patch: Partial<PipeNode>) => void }) {
  const params = node.params ?? []
  const input = node.kind === 'function-input'
  return <div className="field">
    <label>{input ? '함수 입력 변수' : '함수 출력 변수'}</label>
    <div className="small muted">변수마다 별도의 핀이 생깁니다. 이름을 바꿔도 연결은 유지됩니다.</div>
    {params.map((param) => <div className="pipe-parameter" key={param.id}>
      <input aria-label={`${input ? '입력' : '출력'} 변수 이름`} value={param.name} disabled={locked} onChange={(e) => onPatch({ params: params.map((p) => p.id === param.id ? { ...p, name: e.target.value } : p) })} />
      <select aria-label={`${param.name} 타입`} value={param.type} disabled={locked} onChange={(e) => onPatch({ params: params.map((p) => p.id === param.id ? { ...p, type: e.target.value as DataShape } : p) })}>
        {Object.entries(PARAM_TYPE_NAME).map(([type, name]) => <option key={type} value={type}>{name}</option>)}
      </select>
      <button className="ghost" title={`${param.name} 변수 삭제`} disabled={locked} onClick={() => onPatch({ params: params.filter((p) => p.id !== param.id) })}>×</button>
    </div>)}
    <button disabled={locked} onClick={() => onPatch({ params: [...params, { id: newNodeId(), name: uniqueName(input ? '입력' : '결과', params.map((p) => p.name)), type: 'single' }] })}>+ {input ? '입력' : '출력'} 변수</button>
  </div>
}

function TerminalField({ terminals, value, disabled, label = '사용할 터미널', onChange }: { terminals: TerminalInfo[]; value?: string; disabled: boolean; label?: string; onChange: (id: string) => void }) {
  const available = terminals.filter((t) => isAgent(t) && t.exited === undefined)
  return <select aria-label={label} value={value ?? ''} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
    <option value="">열려 있는 터미널을 고르세요</option>
    {value && !available.some((t) => t.id === value) && <option value={value}>닫힌 터미널, 다시 선택하세요</option>}
    {available.map((t) => <option key={t.id} value={t.id}>{t.title} ({KIND_LABEL[t.kind]}{t.activity === 'working' ? ', 작업 중' : ''})</option>)}
  </select>
}

function FunctionValues({ node, params, draft, env, locked, onPatch }: { node: PipeNode; params: FunctionParam[]; draft: Draft; env: Env; locked: boolean; onPatch: (patch: Partial<PipeNode>) => void }) {
  return <>{params.map((param, index) => {
    const linked = draft.edges.some((e) => e.to === node.id && isDataEdge(draft, e) && (e.toPort ?? params[0]?.id) === param.id)
    const kind = sourceKind(param.type)
    const options = kind === 'task' ? env.tasks.filter(isOpenTask).map((t) => ({ id: t.id, title: t.title, detail: `${t.id} ${t.status}`, search: t.body }))
      : kind === 'spec' ? env.specs.map((s) => ({ id: s.id, title: s.title, search: s.content }))
      : kind === 'feature' ? env.specs.flatMap((s) => s.features.map((f) => ({ id: `${s.id}#${f.id}`, title: f.name, detail: `${s.title} ${f.id}`, search: `${f.purpose} ${f.acs.map((a) => a.text).join(' ')}` }))) : null
    return <div className="field" key={param.id}>
      <label>{param.name} ({PARAM_TYPE_NAME[param.type]}{linked ? ', 핀으로 연결됨' : ''})</label>
      {param.type === 'terminal'
        ? linked ? <div className="small muted">연결된 터미널을 사용합니다.</div> : <TerminalField terminals={env.terminals} label={`${param.name} 기본값`} disabled={locked} value={node.values?.[param.id]} onChange={(id) => onPatch({ values: { ...node.values, [param.id]: id } })} />
        : options ? linked ? <div className="small muted">연결된 {PARAM_TYPE_NAME[param.type]} 값을 사용합니다.</div> : <SourcePicker key={`${node.id}:${param.id}:${param.type}`} label={`${param.name} 기본값`} options={options} multiple={isListShape(param.type)} disabled={locked} value={node.values?.[param.id] ?? ''} onChange={(value) => onPatch({ values: { ...node.values, [param.id]: value } })} />
        : param.type === 'boolean' ? <select aria-label={`${param.name} 기본값`} disabled={locked || linked} value={linked ? '' : node.values?.[param.id] ?? 'false'} onChange={(e) => onPatch({ values: { ...node.values, [param.id]: e.target.value } })}>{linked ? <option value="">연결된 Bool 값을 사용합니다</option> : <><option value="false">False (거짓)</option><option value="true">True (참)</option></>}</select>
        : param.type === 'number' ? <input aria-label={`${param.name} 기본값`} type="number" step="any" disabled={locked || linked} value={linked ? '' : node.values?.[param.id] ?? '0'} placeholder={linked ? '연결된 숫자 값을 사용합니다' : ''} onChange={(e) => onPatch({ values: { ...node.values, [param.id]: e.target.value } })} />
        : <textarea aria-label={`${param.name} 기본값`} rows={2} disabled={locked || linked} value={node.values?.[param.id] ?? (node.kind === 'template' && index === 0 ? node.text : '')} placeholder={linked ? '연결된 노드의 값을 사용합니다' : param.type === 'list' ? '한 줄에 한 항목' : '핀을 연결하거나 기본값을 입력하세요'} onChange={(e) => onPatch({ values: { ...node.values, [param.id]: e.target.value } })} />}
    </div>
  })}</>
}

function NodePanel({
  node,
  draft,
  env,
  run,
  tabs,
  locked,
  onPatch,
  onRename,
  onExtract,
  onConnect,
  onAddAfter,
  onRemove,
  onOpenTemplate,
  onShowTerminal
}: {
  node: PipeNode
  draft: Draft
  env: Env
  run?: RunState
  tabs: TerminalInfo[]
  locked: boolean
  onPatch: (p: Partial<PipeNode>) => void
  onRename: (name: string) => void
  onExtract: (v: InnerValue) => void
  onConnect: () => void
  onAddAfter: (k: NodeKind) => void
  onRemove: () => void
  onOpenTemplate: (id: string) => void
  onShowTerminal: (termId: string) => void
}) {
  const status = nodeStatus(run, node.id)
  const runs = nodeRuns(run, node.id)
  const nm = (id: string) => nodeName(draft.nodes.find((n) => n.id === id) ?? { id })
  const inputs = draft.edges.filter((e) => e.to === node.id).map((e) => nm(e.from))
  const outputs = draft.edges.filter((e) => e.from === node.id).map((e) => nm(e.to))
  const output = (id: string) => run?.nodes[id]?.status === 'done' ? run.nodes[id].output : undefined
  const inner = (() => { try { return innerValues(node, env, draft, output) } catch { return [] } })()
  const schemaLinked = draft.edges.some((e) => e.to === node.id && isDataEdge(draft, e) && (e.toPort === AGENT_PORT.schema || edgeShape(draft, e, env) === 'schema'))
  const jsonResult = (() => {
    if (node.kind !== 'dictionary' && node.kind !== 'property') return undefined
    try {
      const text = dataValue(draft, node.id, env)
      if (outputRefs(text).some((id) => output(id) === undefined)) return undefined
      return { value: parseJson(fillOutputs(text, (id) => output(id) ?? '')) }
    } catch { return undefined }
  })()
  const target = specTarget(node, env)
  const linkedTerminal = hasTerminalInput(draft, node, env)
  // 실행 노드의 결과가 들어갈 자리는 "[셸의 출력]"처럼 보여 준다
  const preview = (() => {
    try {
      if (node.kind === 'terminal') return env.terminals.find((t) => t.id === node.ref)?.title ?? '사용할 터미널을 고르세요'
      let text = isData(node) ? dataValue(draft, node.id, env) : node.kind === 'complete' ? '' : nodeInput(draft, node.id, env)
      const schema = agentSchema(draft, node.id, env)
      if (schema) text = structuredPrompt(text, schema)
      const refs = outputRefs(text)
      const pending = refs.some((id) => output(id) === undefined) || (!refs.length && text.includes('\u0000계산:'))
      return fillOutputs(text, (id) => output(id) ?? `[${nm(id)}의 출력]`, pending)
    } catch (e) {
      return e instanceof Error ? e.message : String(e)
    }
  })()
  const listItems = (() => {
    try {
      return node.kind === 'list' && inputs.length ? dataItems(draft, node.id, env).map((t) => fillOutputs(t, (id) => output(id) ?? `[${nm(id)}의 출력]`, outputRefs(t).some((id) => output(id) === undefined))) : []
    } catch {
      return []
    }
  })()
  const items = node.items ?? []
  const tpl = node.kind === 'template' ? env.library.find((p) => p.id === node.ref) : undefined
  const task = node.kind === 'task' || node.kind === 'complete' ? env.tasks.find((t) => t.id === node.ref) : undefined
  const linkedTasks =
    node.kind === 'complete'
      ? draft.edges
          .filter((e) => e.to === node.id && isDataEdge(draft, e) && edgeShape(draft, e, env) === 'task')
          .map((e) => draft.nodes.find((n) => n.id === e.from))
          .filter((n): n is PipeNode => !!n)
      : []

  return (
    <>
      <NameField key={node.id} name={nodeName(node)} kind={KIND_LABEL[node.kind]} disabled={locked || isFunctionBoundary(node)} onRename={onRename} />
      <PipelineValue key={`${node.id}:${run?.runId ?? ''}`} node={node} graph={draft} env={env} run={run} states={runs} />
      {node.kind === 'print' && <div className="field">
        <label>출력할 값</label>
        {draft.edges.some((e) => e.to === node.id && isDataEdge(draft, e))
          ? <div className="small muted">연결된 값을 실행 시 출력 로그에 표시합니다.</div>
          : <textarea aria-label="Print 출력할 값" rows={3} value={node.text} disabled={locked} placeholder="직접 입력하거나 데이터 핀에 값을 연결하세요" onChange={(e) => onPatch({ text: e.target.value })} />}
        <div className="small muted">텍스트·리스트·JSON·Bool·숫자를 확인할 수 있습니다. 실행 핀을 연결하면 출력한 뒤 다음 작업으로 이어집니다.</div>
      </div>}
      {node.kind === 'if' && <>
        <div className="small muted">Bool 조건이 참이면 True, 거짓이면 False 경로로 실행합니다. 비교·논리 노드의 빨간 출력 핀을 조건에 연결하세요.</div>
        <FunctionValues node={node} params={functionParams(node, env).inputs} draft={draft} env={env} locked={locked} onPatch={onPatch} />
      </>}
      {isLogic(node) && <>
        {node.kind === 'compare' && <div className="grid2">
          <div className="field"><label>비교 타입</label><select aria-label="비교 타입" disabled={locked} value={node.compareType ?? 'number'} onChange={(e) => {
            const compareType = e.target.value as NonNullable<PipeNode['compareType']>
            onPatch({ compareType, operation: compareType !== 'number' && !['eq', 'ne'].includes(node.operation ?? 'eq') ? 'eq' : node.operation, values: Object.fromEntries(functionParams(node, env).inputs.map((p) => [p.id, defaultValue(compareType)])) })
          }}>{(['number', 'single', 'boolean'] as const).map((type) => <option key={type} value={type}>{PARAM_TYPE_NAME[type]}</option>)}</select></div>
          <div className="field"><label>비교 연산</label><select aria-label="비교 연산" disabled={locked} value={node.operation ?? 'eq'} onChange={(e) => onPatch({ operation: e.target.value as PipeNode['operation'] })}>
            {Object.entries(COMPARE_OPS).filter(([op]) => !node.compareType || node.compareType === 'number' || ['eq', 'ne'].includes(op)).map(([op, label]) => <option key={op} value={op}>{label}</option>)}
          </select></div>
        </div>}
        <div className="small muted">{node.kind === 'compare' ? '같은 타입의 A와 B를 비교합니다. 텍스트는 대소문자·공백까지 일치해야 같습니다.' : node.kind === 'and' ? 'A와 B가 모두 참이면 True입니다.' : node.kind === 'or' ? 'A와 B 중 하나라도 참이면 True입니다.' : '입력 Bool 값을 반전합니다.'}</div>
        <FunctionValues node={node} params={functionParams(node, env).inputs} draft={draft} env={env} locked={locked} onPatch={onPatch} />
      </>}
      {(node.kind === 'boolean' || node.kind === 'number') && <div className="field">
        <label>{KIND_LABEL[node.kind]} 값</label>
        {inputs.length ? <div className="small muted">연결된 값을 {KIND_LABEL[node.kind]}로 변환합니다. {node.kind === 'boolean' ? 'true 또는 false만 허용합니다.' : '유효한 숫자만 허용합니다.'}</div>
          : node.kind === 'boolean' ? <select aria-label="Bool 값" disabled={locked} value={node.text || 'false'} onChange={(e) => onPatch({ text: e.target.value })}><option value="false">False (거짓)</option><option value="true">True (참)</option></select>
          : <input aria-label="숫자 값" type="number" step="any" disabled={locked} value={node.text || '0'} onChange={(e) => onPatch({ text: e.target.value })} />}
      </div>}
      {node.kind === 'schema' && <div className="field">
        <label>출력 필드</label>
        <OutputFields fields={node.fields ?? []} disabled={locked} onChange={(fields) => onPatch({ fields })} />
        <div className="small muted">Claude·Codex의 출력 구조 핀에 연결하면 이 형식으로 응답을 요청합니다.</div>
      </div>}
      {node.kind === 'dictionary' && <div className="field">
        <label>Dictionary 값</label>
        {inputs.length ? <div className="small muted">{inputs.join(', ')}의 JSON 객체를 읽습니다. 다시 실행하면 새 결과를 표시합니다.</div> : <textarea aria-label="Dictionary JSON" rows={6} disabled={locked} value={node.text} placeholder={'{ "result": "" }'} onChange={(e) => onPatch({ text: e.target.value })} />}
      </div>}
      {node.kind === 'property' && <div className="field">
        <label>필드 경로</label>
        <input aria-label="JSON 필드 경로" value={node.pointer ?? ''} disabled={locked} placeholder="/result 또는 /items/0/value" onChange={(e) => onPatch({ pointer: e.target.value })} />
        <div className="small muted">연결된 원본에서 해당 키나 배열 인덱스를 읽습니다. 빈 경로는 전체 값입니다. 키의 /는 ~1, ~는 ~0으로 적으세요.</div>
      </div>}
      {jsonResult && <details className="field pipe-json-result">
        <summary>필드 꺼내기</summary>
        <JsonTree value={jsonResult.value} disabled={locked} onExtract={(path) => onExtract({ kind: 'property', pointer: toPointer(path), label: path.join(' / ') })} />
      </details>}
      {isFunctionBoundary(node) && <>
        <div className="small muted">함수의 고정 {node.kind === 'function-input' ? '입력' : '출력'} 노드입니다.</div>
        <FunctionParameters node={node} locked={locked} onPatch={onPatch} />
        {node.kind === 'function-output' && <FunctionValues node={node} params={node.params ?? []} draft={draft} env={env} locked={locked} onPatch={onPatch} />}
      </>}
      {node.kind === 'terminal' && <div className="field">
        <label>사용할 터미널</label>
        <TerminalField terminals={env.terminals} value={node.ref} disabled={locked} onChange={(ref) => onPatch({ ref })} />
        <div className="small muted">출력 핀을 같은 종류의 Codex·Claude Code 노드의 터미널 입력에 연결하세요. 선택한 탭에서 실행합니다.</div>
      </div>}
      {node.kind === 'item' && <div className="field">
        <label>항목 인덱스 (0부터 시작)</label>
        <input aria-label="항목 인덱스" type="number" min="0" step="1" value={node.index ?? 0} disabled={locked} onChange={(e) => onPatch({ index: Math.max(0, Math.trunc(Number(e.target.value))) })} />
        <div className="small muted">연결된 리스트의 해당 항목을 읽습니다. 원본 값이 바뀌면 함께 바뀝니다.</div>
      </div>}
      {node.kind === 'foreach' && <>
        <div className="small muted">리스트를 한 항목씩 순서대로 처리합니다. 반복 본문에 작업을 연결하고 항목·인덱스 핀으로 값을 넘기세요. 본문 끝을 다시 연결할 필요가 없습니다. 모든 반복을 마치면 완료 핀으로 넘어갑니다.</div>
        <FunctionValues node={node} params={functionParams(node, env).inputs} draft={draft} env={env} locked={locked} onPatch={onPatch} />
      </>}
      <div className="small muted" title="이름을 바꿔도 이어진 선은 그대로입니다">
        {KIND_LABEL[node.kind]} {isData(node) ? `데이터 노드 (${SHAPE_NAME[dataShape(node)]})` : '액션 노드'}
      </div>
      {status && <Badge kind={status === 'done' ? 'pass' : status === 'failed' ? 'fail' : ''}>{STATUS_LABEL[status]}</Badge>}
      {runs.length > 0 && (
        <div className="pipe-runs">
          {runs.map(([k, st]) => (
            <div key={k} className="row" style={{ margin: '4px 0' }}>
              {k !== node.id && <span className="small">{st.name ?? nodeName(node)}</span>}
              <Badge kind={st.status === 'done' ? 'pass' : st.status === 'failed' ? 'fail' : ''}>{STATUS_LABEL[st.status]}</Badge>
              {st.message && <span className="small muted">{st.message}</span>}
              {st.termId && tabs.some((t) => t.id === st.termId) && <button onClick={() => onShowTerminal(st.termId!)}>터미널 보기</button>}
              {st.output !== undefined && (
                <details className="pipe-preview" style={{ width: '100%' }}>
                  <summary className="small">{node.kind === 'print' ? 'Print 출력' : isAgent(node) ? '최종 응답' : '명령 출력 (데이터 출력으로 넘긴 글)'}</summary>
                  <pre>{st.output || '(출력 없음)'}</pre>
                </details>
              )}
              {st.structuredOutput && <details className="pipe-json-result" style={{ width: '100%' }}>
                <summary>필드 꺼내기</summary>
                <JsonTree value={st.structuredOutput} disabled={locked} onExtract={(path) => onExtract({ kind: 'property', pointer: toPointer(path), label: path.join(' / ') })} />
              </details>}
              {st.status === 'running' && !st.code && (
                <button title="응답 끝 신호가 오지 않았을 때 직접 넘깁니다" onClick={() => run && void api.markNodeDone(run.runId, k)}>
                  끝남으로 넘기기
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {AGENT_KINDS.includes(node.kind) && (
        <>
          <div className="grid2">
            <div className="field">
              <label>종류</label>
              <select value={node.kind} disabled={locked} onChange={(e) => onPatch({ kind: e.target.value as NodeKind, session: undefined, model: undefined })}>
                {AGENT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>터미널</label>
              <select aria-label="터미널 실행 방식" value={linkedTerminal ? 'input' : node.terminal} disabled={locked || linkedTerminal} onChange={(e) => onPatch({ terminal: e.target.value as PipeNode['terminal'] })}>
                {linkedTerminal && <option value="input">입력 핀에 연결한 터미널</option>}
                <option value="new">{node.session ? '선택한 세션에서' : '새 탭에서'}</option>
                <option value="continue">앞 노드 터미널에서 이어서</option>
              </select>
            </div>
          </div>
          {linkedTerminal && <div className="small muted">터미널 입력에 연결된 탭에서 실행합니다. 터미널 출력으로 뒤 노드에 같은 탭을 넘길 수 있습니다.</div>}
          {(node.kind === 'claude' || node.kind === 'codex') && node.terminal === 'new' && !linkedTerminal && (
            <SessionField kind={node.kind} value={node.session} disabled={locked} onChange={(session) => onPatch({ session })} />
          )}
          {node.terminal === 'new' && !linkedTerminal && (
            <div className="field">
              <label>탭 이름</label>
              <input
                aria-label="탭 이름"
                value={node.tabTitle ?? ''}
                maxLength={100}
                disabled={locked}
                placeholder={`${{ shell: '터미널', claude: 'Claude Code', codex: 'Codex' }[node.kind as 'shell' | 'claude' | 'codex']} ${node.name || node.id}`}
                onChange={(e) => onPatch({ tabTitle: e.target.value || undefined })}
              />
              <div className="small muted">새 탭으로 열 때 위 탭에 보일 이름이에요. 비우면 종류와 노드 이름을 씁니다.{node.session ? ' 선택한 세션의 탭이 이미 열려 있으면 그 탭을 그대로 써요.' : ''}</div>
            </div>
          )}
          {(node.kind === 'claude' || node.kind === 'codex') && <AgentOptionsFields kind={node.kind} value={{ model: node.model }} showEffort={false} disabled={locked} onChange={onPatch} />}
          {isAgent(node) && <fieldset className="field pipe-message-peers">
            <legend>대화 연결</legend>
            <div className="small muted">선택한 상대와 같은 실행 안에서 메시지를 주고받습니다. 실행 순서는 바뀌지 않습니다. 동시에 협업하려면 시작에서 각 노드로 실행 선을 연결하세요.</div>
            {draft.nodes.filter((peer) => isAgent(peer) && peer.id !== node.id).map((peer) => {
              const selected = messagePeers(draft, node.id).map((n) => n.id)
              return <label key={peer.id} className="small"><input type="checkbox" checked={selected.includes(peer.id)} disabled={locked} onChange={(e) => onPatch({ peers: e.target.checked ? [...selected, peer.id] : selected.filter((id) => id !== peer.id) })} /> {nodeName(peer)} ({KIND_LABEL[peer.kind]})</label>
            })}
            {!draft.nodes.some((peer) => isAgent(peer) && peer.id !== node.id) && <div className="small muted">연결할 Claude 또는 Codex 노드를 추가하세요.</div>}
            <div className="small muted">작업 중 수신 도구로 메시지를 확인하며, 수신 대기 중에는 도착 즉시 전달됩니다. 작업 완료·중지 시 연결이 닫힙니다.</div>
          </fieldset>}
          <div className="field">
            <label>{node.kind === 'shell' ? '명령 (여러 줄이면 차례로 실행)' : '프롬프트'}</label>
            <textarea
              className="task-body"
              value={node.text}
              disabled={locked}
              placeholder={node.kind === 'shell' ? '예: npm test' : `예: 로그인 API를 구현해${draft.template ? ' (Input의 변수 핀을 연결하거나 {{변수 이름}}을 사용하세요)' : ''}`}
              onChange={(e) => onPatch({ text: e.target.value })}
            />
          </div>
          {isAgent(node) && <div className="field">
            <label>출력 형식</label>
            <select aria-label="출력 형식" value={schemaLinked || node.fields ? 'json' : 'text'} disabled={locked || schemaLinked} onChange={(e) => onPatch({ fields: e.target.value === 'json' ? defaultOutputFields() : undefined })}>
              <option value="text">자유 텍스트</option>
              <option value="json">구조화된 JSON</option>
            </select>
            {schemaLinked ? <div className="small muted">출력 구조 핀에 연결한 노드의 필드·작성 규칙을 사용합니다.</div> : node.fields && <OutputFields fields={node.fields} disabled={locked} onChange={(fields) => onPatch({ fields })} />}
            <div className="small muted">프롬프트 핀에 텍스트·데이터를 연결할 수 있습니다. 구조화된 응답은 필수 키와 타입을 검사하며, 맞지 않으면 뒤 작업을 멈춥니다.</div>
            <button disabled={locked} onClick={() => onExtract({ kind: 'dictionary', label: `${nodeName(node)} 결과` })}>+ 결과 Dictionary</button>
          </div>}
        </>
      )}

      {node.kind === 'template' && (
        <>
          <div className="field">
            <label>호출할 함수</label>
            <div className="row" style={{ margin: 0 }}>
              <select value={node.ref ?? ''} disabled={locked} onChange={(e) => onPatch({ ref: e.target.value })}>
                {!tpl && <option value="">골라 주세요</option>}
                {env.library
                  .filter((p) => p.template && p.id !== draft.id)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title}
                    </option>
                  ))}
              </select>
              {tpl && <button onClick={() => onOpenTemplate(tpl.id)}>열기</button>}
            </div>
          </div>
          {tpl && (
            <div className="small muted">
              함수의 Input·Output에서 변수 이름과 타입을 설정합니다. 함수 변경은 다음 호출부터 반영됩니다.
            </div>
          )}
          <FunctionValues node={node} params={functionParams(node, env).inputs} draft={draft} env={env} locked={locked} onPatch={onPatch} />
          <div className="small muted">출력: {functionParams(node, env).outputs.map((p) => `${p.name} (${PARAM_TYPE_NAME[p.type]})`).join(', ') || '없음'}</div>
        </>
      )}

      {node.kind === 'add' && <>
        <div className="small muted">A 뒤에 B를 그대로 이어 붙입니다. 입력 핀에 텍스트를 연결하거나 아래에 직접 적으세요. 공백·줄바꿈은 입력한 만큼만 들어갑니다.</div>
        <FunctionValues node={node} params={functionParams(node, env).inputs} draft={draft} env={env} locked={locked} onPatch={onPatch} />
      </>}

      {node.kind === 'text' &&
        (inputs.length > 0 ? (
          <div className="field">
            <label>글 (입력 {inputs.join(', ')}에서 들어온 글을 그대로 내보냅니다. 고칠 수 없습니다)</label>
            <textarea className="task-body" value={preview} readOnly disabled title="입력 선을 끊으면 직접 적을 수 있습니다" />
          </div>
        ) : (
          <div className="field">
            <label>글</label>
            <textarea className="task-body" value={node.text} disabled={locked} placeholder="프롬프트에 붙일 글" onChange={(e) => onPatch({ text: e.target.value })} />
          </div>
        ))}

      {node.kind === 'list' &&
        (inputs.length > 0 ? (
          <div className="field">
            <label>항목 {listItems.length}개 (입력 {inputs.join(', ')}에서 들어온 데이터를 항목으로 모읍니다. 고칠 수 없습니다)</label>
            <ol className="pipe-list-items small">
              {listItems.map((t, i) => (
                <li key={i}>{short(t, 60)}</li>
              ))}
            </ol>
          </div>
        ) : (
          <div className="field">
            <label>항목 {items.filter((t) => t.trim()).length}개 (실행 노드에 들어가면 빈 줄로 이어 한 번에 붙습니다)</label>
            <div className="pipe-list-items">
              {items.map((t, i) => (
                <div key={i} className="row" style={{ margin: 0, alignItems: 'flex-start' }}>
                  <span className="small muted">{i + 1}</span>
                  <textarea
                    rows={2}
                    value={t}
                    disabled={locked}
                    placeholder="항목 글"
                    onChange={(e) => onPatch({ items: items.map((x, k) => (k === i ? e.target.value : x)) })}
                  />
                  <button className="ghost" title="항목 지우기" disabled={locked} onClick={() => onPatch({ items: items.filter((_, k) => k !== i) })}>
                    ×
                  </button>
                </div>
              ))}
            </div>
            <button disabled={locked} onClick={() => onPatch({ items: [...items, ''] })}>
              + 항목
            </button>
          </div>
        ))}

      {node.kind === 'join' && (
        <div className="field">
          <label>구분자 (비우면 빈 줄, \n은 줄바꿈)</label>
          <input value={node.text} disabled={locked} onChange={(e) => onPatch({ text: e.target.value })} />
          <div className="small muted">들어오는 글을 위에 있는 노드부터 차례로 잇습니다. 리스트가 들어오면 그 항목들을 하나씩 잇습니다.</div>
        </div>
      )}

      {(node.kind === 'task' || node.kind === 'complete') && (
        <div className="field">
          <label>{node.kind === 'task' ? '가져올 할 일' : '완료할 할 일 (이어진 할 일 노드도 완료합니다)'}</label>
          <SourcePicker key={node.id} label={node.kind === 'task' ? '가져올 할 일' : '완료할 할 일'} options={env.tasks.filter(isOpenTask).map((t) => ({ id: t.id, title: t.title, detail: `${t.id} ${t.status}`, search: t.body }))} value={node.ref ?? ''} disabled={locked} onChange={(value) => onPatch({ ref: value || undefined })} />
          {node.ref && !task && <div className="small" style={{ color: 'var(--bad)' }}>할 일을 찾을 수 없습니다 ({node.ref})</div>}
          {linkedTasks.length > 0 && <div className="small muted">이어진 할 일: {linkedTasks.map((n) => n.kind === 'task' ? `${n.ref} ${env.tasks.find((t) => t.id === n.ref)?.title ?? nodeName(n)}` : `${nodeName(n)} (Task)`).join(', ')}</div>}
        </div>
      )}

      {node.kind === 'skill' && (
        <div className="field">
          <label>스킬 (실행할 때마다 스킬 파일의 지금 내용을 내보냅니다)</label>
          <select value={node.ref ?? ''} disabled={locked} onChange={(e) => onPatch({ ref: e.target.value || undefined })}>
            {!env.skills.some((s) => s.id === node.ref) && <option value="">골라 주세요</option>}
            {env.skills.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({skillOrigin(s)})
              </option>
            ))}
          </select>
          {(() => {
            const s = env.skills.find((x) => x.id === node.ref)
            if (!s) return node.ref ? <div className="small" style={{ color: 'var(--bad)' }}>스킬을 찾을 수 없습니다 ({node.ref})</div> : null
            return (
              <div className="small muted">
                {s.description}
                <br />
                <code>{s.file}</code>
              </div>
            )
          })()}
        </div>
      )}

      {node.kind === 'design' && (
        <div className="field">
          <label>설계 (실행할 때마다 설계 문서의 지금 본문을 내보냅니다)</label>
          <select value={node.ref ?? ''} disabled={locked} onChange={(e) => onPatch({ ref: e.target.value || undefined })}>
            {!env.designs.some((d) => d.id === node.ref) && <option value="">골라 주세요</option>}
            {env.designs.map((d) => (
              <option key={d.id} value={d.id}>
                {designLabel(d)}
              </option>
            ))}
          </select>
          {node.ref && !env.designs.some((d) => d.id === node.ref) && <div className="small" style={{ color: 'var(--bad)' }}>설계를 찾을 수 없습니다 ({node.ref})</div>}
        </div>
      )}

      {SPEC_KINDS.includes(node.kind) && (
        <div className="field">
          <label>{node.kind === 'spec' ? '기능 명세 (실행할 때마다 명세의 지금 내용을 내보냅니다)' : node.kind === 'feature' ? '기능' : '수용 기준'}</label>
          <SourcePicker key={node.id} label={KIND_LABEL[node.kind]} value={node.ref ?? ''} disabled={locked} onChange={(value) => onPatch({ ref: value || undefined })} options={env.specs.flatMap<SourceOption>((s) => node.kind === 'spec'
            ? [{ id: s.id, title: s.title, search: s.content }]
            : s.features.flatMap((f) => node.kind === 'feature'
              ? [{ id: `${s.id}#${f.id}`, title: f.name, detail: `${s.title} ${f.id}`, search: `${f.purpose} ${f.acs.map((a) => a.text).join(' ')}` }]
              : f.acs.map((a) => ({ id: `${s.id}#${a.id}`, title: a.text, detail: `${s.title} ${f.name} AC${a.num}` }))))} />
          {node.ref && !(node.kind === 'spec' ? target.spec : node.kind === 'feature' ? target.feature : target.ac) && (
            <div className="small" style={{ color: 'var(--bad)' }}>
              {KIND_LABEL[node.kind]}을(를) 찾을 수 없습니다 ({node.ref})
            </div>
          )}
        </div>
      )}

      {inner.length > 0 && (
        <div className="field">
          <label>꺼내기 ({node.kind === 'spec' ? '기능' : node.kind === 'list' ? '항목' : node.kind === 'feature' ? '수용 기준' : '필드'}를 새 데이터 노드로 꺼냅니다. 출력 핀을 빈 곳에 놓아도 됩니다)</label>
          <div className="pipe-inner">
            {inner.map((v, i) => (
              <button key={v.ref ?? i}className="ghost" disabled={locked} title={v.label} onClick={() => onExtract(v)}>
                + {short(v.label, 34)}
              </button>
            ))}
          </div>
        </div>
      )}

      {preview && node.kind !== 'text' && node.kind !== 'foreach' && (
        <details className="pipe-preview">
          <summary className="small">{node.kind === 'if' ? '조건 (Bool)' : isLogic(node) ? '계산 결과 (Bool)' : node.kind === 'terminal' ? '선택한 터미널' : isData(node) ? '내보내는 값' : node.kind === 'template' ? '함수에 넘길 입력' : '실제로 보낼 글'}</summary>
          <pre>{preview}</pre>
        </details>
      )}

      <div className="small muted">
        들어옴: {inputs.length ? inputs.join(', ') : '없음'}
      </div>
      <div className="small muted">
        나감: {outputs.length ? outputs.join(', ') : '없음'}
      </div>
      <div className="row">
        <button disabled={locked || node.kind === 'function-output'} onClick={onConnect}>
          이어 줄 노드 고르기
        </button>
        {!isData(node) && node.kind !== 'function-output' && (
          <select value="" disabled={locked} onChange={(e) => e.target.value && onAddAfter(e.target.value as NodeKind)}>
            <option value="">+ 뒤에 새 노드</option>
            {AGENT_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
            <option value="complete">{KIND_LABEL.complete}</option>
            <option value="print">Print</option>
          </select>
        )}
        <button className="danger" disabled={locked || isFunctionBoundary(node)} onClick={onRemove}>
          노드 삭제
        </button>
      </div>
    </>
  )
}

/** 그래프 그리기. 처음 한 번 만들고, 이후에는 바뀐 노드·선·상태만 고친다. */
function Canvas({
  draft,
  env,
  run,
  sel,
  connectFrom,
  locked,
  canConnect,
  onConnect,
  onTapNode,
  onOpenNode,
  onTapEdge,
  onTapBackground,
  onMoved,
  onMenu,
  children
}: {
  draft: Draft
  env: Env
  run?: RunState
  sel: Sel
  connectFrom: string | null
  locked: boolean
  canConnect: (from: string, to: string, pin?: OutPin, toPort?: string) => boolean
  onConnect: (from: string, to: string, pin?: OutPin, toPort?: string) => void
  onTapNode: (id: string) => void
  onOpenNode: (id: string) => void
  onTapEdge: (edge: PipeEdge) => void
  onTapBackground: () => void
  onMoved: (id: string, x: number, y: number) => void
  /** 노드 검색 메뉴 열기: 화면 위치, 그래프 위치, 핀을 끌어 놓은 경우 그 출발 노드와 핀 */
  onMenu: (rendered: Pt, model: Pt, from?: string, pin?: OutPin) => void
  children?: React.ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const cy = useRef<Core | null>(null)
  const dark = useDark()
  const fitted = useRef<string | null>(null)
  const shown = useRef(0)
  const h = useRef({ canConnect, onConnect, onTapNode, onOpenNode, onTapEdge, onTapBackground, onMoved, onMenu, locked })
  h.current = { canConnect, onConnect, onTapNode, onOpenNode, onTapEdge, onTapBackground, onMoved, onMenu, locked }
  useWheelZoom(ref, cy)

  useEffect(() => {
    if (!ref.current) return
    const theme = cardTheme(dark)
    const accent = theme.accent
    const execColor = theme.exec
    const instance = cytoscape({
      container: ref.current,
      minZoom: 0.25,
      maxZoom: 2.5,
      style: [
        {
          selector: 'node',
          style: {
            shape: 'round-rectangle',
            'corner-radius': CARD_RADIUS,
            'background-color': theme.panel,
            'background-opacity': 1,
            'border-width': 1,
            'border-color': dark ? '#2c323d' : '#d5d9e0',
            label: '',
            width: EXEC_W,
            height: EXEC_H,
            'bounds-expansion': PIN
          } as unknown as cytoscape.Css.Node
        },
        { selector: 'node[?data]', style: { height: DATA_H, width: DATA_W } },
        ...NODE_KINDS_UI.map((k) => ({ selector: `node[kind = "${k}"]`, style: pinStyle(pinsOf(k), execColor, theme.panel) as unknown as cytoscape.Css.Node })),
        // 실행 중인 노드는 강조색 테두리와 은은한 빛, 실패는 빨간 테두리. 완료는 머리 띠의 꼬리표로 충분하다
        { selector: 'node.running, node.starting', style: { 'border-width': 2, 'border-color': accent, 'underlay-color': accent, 'underlay-opacity': 0.18, 'underlay-padding': 5, 'underlay-shape': 'round-rectangle' } as unknown as cytoscape.Css.Node },
        { selector: 'node.failed', style: { 'border-color': theme.bad, 'border-width': 2 } },
        { selector: 'node.skipped', style: { opacity: 0.45 } },
        { selector: 'node.unused', style: { opacity: 0.4 } },
        { selector: 'node[kind = "start"]', style: { width: 110, height: 40 } },
        { selector: 'node.sel', style: { 'overlay-color': accent, 'overlay-opacity': 0.12, 'overlay-padding': 6 } },
        // 상세 패널의 sel과 별개로 Shift+클릭·영역 선택된 모든 노드에 외곽선을 표시한다.
        { selector: 'node:selected', style: { 'outline-color': accent, 'outline-width': 2, 'outline-offset': 4 } },
        { selector: 'node.source, node.eh-source', style: { 'border-color': '#d0702a', 'border-width': 3 } },
        { selector: 'node.eh-target', style: { 'border-color': accent, 'border-width': 3.5 } },
        {
          // 선은 출력 핀 중심에서 나와 맞는 입력 핀 중심으로 들어간다
          selector: 'edge',
          style: {
            width: 2.4,
            'line-color': execColor,
            'curve-style': 'unbundled-bezier',
            'edge-distances': 'endpoints',
            'control-point-weights': (e: cytoscape.EdgeSingular) => bezierCtrl(e).w,
            'control-point-distances': (e: cytoscape.EdgeSingular) => bezierCtrl(e).d,
            'source-endpoint': (e: cytoscape.EdgeSingular) => {
              const o = sourceOffset(e)
              return `${o.x}px ${o.y}px`
            },
            'target-endpoint': (e: cytoscape.EdgeSingular) => {
              const o = targetOffset(e)
              // 임시 끝점은 커서 가운데 (edge-distances: endpoints는 양 끝이 모두 직접 정한 위치여야 한다)
              return o ? `${o.x}px ${o.y}px` : '0px 0px'
            }
          } as unknown as cytoscape.Css.Edge
        },
        { selector: 'edge.data', style: { 'line-color': DATA_COLOR, width: 2 } },
        { selector: 'edge.terminal', style: { 'line-color': TERMINAL_COLOR, width: 2 } },
        { selector: 'edge.task', style: { 'line-color': KIND_COLOR.task, width: 2 } },
        { selector: 'edge.boolean', style: { 'line-color': BOOL_COLOR, width: 2 } },
        { selector: 'edge.number', style: { 'line-color': NUMBER_COLOR, width: 2 } },
        { selector: 'edge.message', style: { 'line-color': '#9b6ac4', 'line-style': 'dashed', 'curve-style': 'bezier', 'source-endpoint': 'outside-to-node', 'target-endpoint': 'outside-to-node', 'source-arrow-shape': 'triangle', 'target-arrow-shape': 'triangle', 'source-arrow-color': '#9b6ac4', 'target-arrow-color': '#9b6ac4', label: '대화', 'font-size': 10, color: dark ? '#d0a9ef' : '#7840a4', width: 1.5 } },
        // 지금 실행 중인 노드로 들어가는 실행 선은 흐르는 점선으로 그린다
        { selector: 'edge.live', style: { 'line-color': accent, 'line-style': 'dashed', 'line-dash-pattern': [8, 6] } as unknown as cytoscape.Css.Edge },
        { selector: 'edge.sel, edge.hover', style: { 'line-color': accent, width: 3.4 } },
        { selector: '.eh-ghost-edge, edge.eh-preview', style: { 'line-color': '#d0702a', 'line-style': 'dashed', width: 2 } },
        { selector: '.eh-ghost-edge.eh-preview-active', style: { opacity: 0 } }
      ]
    })
    // 지금 끌고 있는 출력 핀 (실행 노드의 데이터 출력이면 'data')
    let dragPin: OutPin
    let pointer: Pt | undefined
    let releasedAt: Pt | undefined
    const onSourcePin = (source: NodeSingular, point?: Pt) => {
      const s = source.position(), dy = outPin(source, dragPin).dy
      return !!point && Math.hypot(point.x - s.x - source.width() / 2, point.y - s.y - dy) <= Math.max(9 / instance.zoom(), PIN / 2 + 4)
    }
    // 커서를 따라가는 ghost 선에는 edgehandles의 edgeParams가 적용되지 않는다.
    // 타깃 위의 미리 보기와 완성된 선처럼, 누른 출력 핀을 명시한다.
    instance.on('add', 'edge.eh-ghost-edge', (event) => {
      const edge = event.target as cytoscape.EdgeSingular
      const { pin, fromPort } = edgeOf(edge.source().id(), edge.target().id(), dragPin)
      edge.data({ pin, fromPort })
    })
    const targetPins = (source: NodeSingular, target: NodeSingular) => {
      const type = (dragPin && !isExecPort(dragPin)) || source.data('data') ? 'data' : 'exec'
      return ((target.data('pins') as Pin[] | undefined) ?? []).filter((p) => p.side === 'in' && p.type === type)
    }
    const targetPort = (source: NodeSingular, target?: NodeSingular): string | undefined => {
      if (!target || target.empty()) return undefined
      const all = targetPins(source, target)
      const compatible = all.filter((p) => h.current.canConnect(source.id(), target.id(), dragPin, p.id))
      const pins = compatible.length ? compatible : all
      const y = (pointer?.y ?? target.position().y) - target.position().y
      return pins.sort((a, b) => Math.abs(a.dy - y) - Math.abs(b.dy - y))[0]?.id
    }
    instance.on('mousemove tapdrag', (event) => {
      if (event.position) pointer = event.position
      instance.edges('.eh-preview').forEach((e) => {
        const port = targetPort(e.source(), e.target())
        if (port) e.data('toPort', port)
      })
    })
    // edgehandles가 tapend를 처리하기 전에 실제 놓은 위치를 보관한다.
    instance.on('tapend', (event) => { releasedAt = event.position })
    const eh = (instance as unknown as { edgehandles: (o: object) => { start: (n: NodeSingular) => void } }).edgehandles({
      // 빈 곳에 놓을 때는 대상이 비어서 오는데, 여기서 막으면 ehcancel(→ 검색 메뉴)이 오지 않는다
      // edgehandles는 노드 단위로 결과를 기억한다. 가능한 포트가 있으면 허용하고, 놓을 때 고른 포트를 검사한다.
      canConnect: (s: NodeSingular, t: NodeSingular) => !t || t.empty() || targetPins(s, t).some((p) => h.current.canConnect(s.id(), t.id(), dragPin, p.id)),
      // 미리 보기 선도 끌고 있는 핀에서 나오게
      edgeParams: (s: NodeSingular, t: NodeSingular) => ({ data: { ...edgeOf(s.id(), t?.id() ?? '', dragPin, targetPort(s, t)) } }),
      snap: true,
      snapThreshold: 30,
      hoverDelay: 80
    })
    // 핀을 누르면 노드를 옮기지 않고 선을 끈다. 핀은 반쯤 노드 밖에 걸쳐 있으므로 노드가 아니라 화면 전체에서 거리로 찾는다
    let grabbed: NodeSingular | null = null
    instance.on('tapstart', (e) => {
      if (h.current.locked) return
      const r = e.renderedPosition
      const z = instance.zoom()
      const reach = Math.max(9, (PIN / 2 + 4) * z)
      // 실행 노드는 출력 핀이 둘(▶ 실행, ● 데이터)일 수 있다: 누른 쪽을 고른다
      const hits = instance.nodes().toArray().flatMap((x) => {
        const c = x.renderedPosition()
        const kind = x.data('kind') as NodeKind | undefined
        if (!kind) return []
        const pins = ((x.data('pins') as Pin[] | undefined) ?? pinsOf(kind)).filter((p) => p.side === 'out')
        return pins.map((p) => ({ node: x, pin: p.id ?? (p.type === 'data' && !isData({ kind }) ? 'data' : undefined), distance: Math.hypot(r.x - (c.x + x.renderedWidth() / 2), r.y - (c.y + p.dy * z)) })).filter((p) => p.distance <= reach)
      })
      const hit = hits.sort((a, b) => a.distance - b.distance)[0]
      if (!hit) return
      hit.node.ungrabify()
      grabbed = hit.node
      dragPin = hit.pin
      pointer = e.position
      releasedAt = undefined
      eh.start(hit.node)
    })
    instance.on('tapend', () => {
      grabbed?.grabify()
      grabbed = null
    })
    instance.on('ehcomplete', (event, source: NodeSingular, target: NodeSingular, added: cytoscape.EdgeSingular) => {
      pointer = releasedAt ?? event.position ?? pointer
      added.remove()
      if (onSourcePin(source, pointer)) return
      h.current.onConnect(source.id(), target.id(), dragPin, targetPort(source, target))
    })
    // 블루프린트처럼: 핀을 빈 곳에 놓으면 그 자리에 이어 붙일 노드를 검색한다
    instance.on('ehcancel', (e, source: NodeSingular) => {
      const m = releasedAt ?? e.position
      if (m) pointer = m
      const s = source.position()
      if (!m || onSourcePin(source, m) || Math.hypot(m.x - s.x, m.y - s.y) < source.width() / 2 + 30) return
      // 노드 위에 놓았는데 머문 시간이 짧아 대상으로 잡히지 않았으면 그 노드에 바로 잇는다
      const over = instance.nodes().filter((n) => {
        const bb = n.boundingBox({ includeLabels: false, includeOverlays: false })
        // 끄는 동안 커서 밑에 있는 edgehandles의 보이지 않는 노드는 빼고 그래프의 노드만 (kind가 있는 것)
        return !!n.data('kind') && n.id() !== source.id() && m.x >= bb.x1 && m.x <= bb.x2 && m.y >= bb.y1 && m.y <= bb.y2
      })[0]
      if (over) return h.current.onConnect(source.id(), over.id(), dragPin, targetPort(source, over))
      h.current.onMenu(toRendered(instance, m), m, source.id(), dragPin)
    })
    // 빈 곳을 우클릭하면 그 자리에 놓을 노드를 검색한다
    instance.on('cxttap', (e) => {
      if (e.target !== instance || h.current.locked) return
      h.current.onMenu(e.renderedPosition, e.position)
    })
    instance.on('tap', 'node', (e) => h.current.onTapNode(e.target.id()))
    instance.on('dbltap', 'node', (e) => h.current.onOpenNode(e.target.id()))
    instance.on('tap', 'edge', (e) => {
      if (e.target.hasClass('message')) { h.current.onTapNode(e.target.data('source')); return }
      h.current.onTapEdge(edgeOf(e.target.data('source'), e.target.data('target'), e.target.data('fromPort') ?? e.target.data('pin'), e.target.data('toPort')))
    })
    instance.on('tap', (e) => e.target === instance && h.current.onTapBackground())
    // 곡선 조절점은 양 끝 위치로 정하므로 노드가 움직이면 다시 계산한다
    instance.on('position', 'node', (e) => e.target.connectedEdges().updateStyle())
    instance.on('dragfree', 'node', (e) => {
      const p = e.target.position()
      h.current.onMoved(e.target.id(), Math.round(p.x), Math.round(p.y))
    })
    instance.on('mouseover', 'edge', (e) => e.target.addClass('hover'))
    instance.on('mouseout', 'edge', (e) => e.target.removeClass('hover'))
    instance.on('mouseover', 'node, edge', () => ref.current && (ref.current.style.cursor = 'pointer'))
    instance.on('mouseout', 'node, edge', () => ref.current && (ref.current.style.cursor = 'default'))
    cy.current = instance
    // 확인용: 개발 도구나 스모크 확인에서 그래프 상태를 볼 수 있게 노출
    ;(window as unknown as { __orbitPipe?: Core }).__orbitPipe = instance
    fitted.current = null
    const resize = new ResizeObserver(() => instance.resize())
    resize.observe(ref.current)
    let dash = 0
    const flow = setInterval(() => {
      const live = instance.edges('.live')
      if (!live.length) return
      dash = (dash - 1) % 14
      live.style('line-dash-offset', dash)
    }, 50)
    return () => {
      clearInterval(flow)
      resize.disconnect()
      instance.destroy()
      cy.current = null
    }
  }, [dark])

  // 다른 그래프로 바꿨거나, 빈 그래프에 첫 노드가 생겼거나, 새 노드가 화면 밖이면 화면에 맞춘다
  useEffect(() => {
    const c = cy.current
    if (!c) return
    const ids = new Set(draft.nodes.map((n) => n.id))
    const key = `${draft.id}:${draft.nodes.length > 0}`
    // 시작 노드가 있으면 거기서 닿지 않는 노드는 흐리게 (실행되지 않는다)
    const live = draft.nodes.some((n) => n.kind === 'start') ? liveNodes(draft) : null
    c.batch(() => {
      if (!fitted.current?.startsWith(`${draft.id}:`)) c.elements().remove()
      c.nodes().not('.eh-ghost').forEach((n) => void (ids.has(n.id()) || n.remove()))
      for (const n of draft.nodes) {
        const st = live && !live.has(n.id) ? 'unused' : nodeStatus(run, n.id)
        const theme = cardTheme(dark)
        const text = nodeText(n, env, draft)
        const functional = isPortNode(n)
        const pins = functional ? functionGeometry(n, env).pins : pinsOf(n.kind)
        const data = { id: n.id, kind: n.kind, data: isData(n), label: functional ? '' : nodeLabel(text), pins, color: KIND_COLOR[n.kind] }
        let el = c.getElementById(n.id)
        if (el.empty()) el = c.add({ group: 'nodes', data, position: { x: n.x ?? 0, y: n.y ?? 0 } })
        else el.data(data)
        el.style(cardStyle(n, env, text, st === 'unused' || st === 'waiting' ? undefined : st, theme) as unknown as cytoscape.Css.Node)
        const selected = !!sel && 'node' in sel && sel.node === n.id
        el.classes([...el.classes().filter((name) => name.startsWith('eh-')), st ?? '', selected ? 'sel' : '', connectFrom === n.id ? 'source' : ''].filter(Boolean))
      }
      const messages = draft.nodes.flatMap((n) => messagePeers(draft, n.id).filter((peer) => n.id < peer.id).map((peer) => ({ id: `message:${JSON.stringify([n.id, peer.id])}`, source: n.id, target: peer.id })))
      const want = new Set([...draft.edges.map(edgeKey), ...messages.map((edge) => edge.id)])
      c.edges().not('.eh-ghost, .eh-preview').forEach((e) => void (want.has(e.id()) || e.remove()))
      for (const e of draft.edges) {
        const id = edgeKey(e)
        let el = c.getElementById(id)
        if (el.empty()) el = c.add({ group: 'edges', data: { id, source: e.from, target: e.to, pin: e.pin, fromPort: e.fromPort, toPort: e.toPort } })
        const s = !!sel && 'edge' in sel && sameEdge(sel.edge, e)
        const data = isDataEdge(draft, e)
        const into = nodeStatus(run, e.to)
        const live = !data && (into === 'running' || into === 'starting')
        el.classes([...(data ? ['data', edgeShape(draft, e, env)] : []), ...(live ? ['live'] : []), ...(s ? ['sel'] : [])])
      }
      for (const edge of messages) if (c.getElementById(edge.id).empty()) c.add({ group: 'edges', data: edge, classes: 'message' })
    })
    c.style().update()
    const ext = c.extent()
    const outside = c.nodes().some((n) => {
      const b = n.boundingBox({})
      return b.x1 < ext.x1 || b.x2 > ext.x2 || b.y1 < ext.y1 || b.y2 > ext.y2
    })
    if (fitted.current !== key || (outside && draft.nodes.length > shown.current)) {
      fitted.current = key
      if (draft.nodes.length) c.fit(undefined, 50)
      c.zoom(Math.min(c.zoom(), 1.2))
      if (draft.nodes.length) c.center()
    }
    shown.current = draft.nodes.length
  }, [draft, env, run, sel, connectFrom, dark])

  return (
    <div className="graph-wrap pipe-canvas" onContextMenu={(e) => e.preventDefault()}>
      <div ref={ref} className="graph" />
      {children}
    </div>
  )
}

/** 노드 카드에 적을 이름, 꼬리표, 본문. 꼬리표는 종류와 세션 방식이고 실행 중에는 상태가 대신 보인다 */
function nodeText(n: PipeNode, env: Env, draft: Draft): NodeText {
  const name = nodeName(n)
  const library = n.kind === 'template' ? env.library.find((p) => p.id === n.ref)?.title : undefined
  const generic = name.startsWith(KIND_LABEL[n.kind])
  const title = n.kind === 'template' && generic ? (library ?? '함수 선택') : name
  const session = n.terminal === 'continue' && AGENT_KINDS.includes(n.kind) ? '이어서' : n.session ? '세션 불러옴' : ''
  const kind = n.kind === 'compare' ? COMPARE_OPS[n.operation ?? 'eq'] : n.kind === 'template' ? (generic ? KIND_LABEL.template : (library ?? '함수 선택')) : generic ? '' : KIND_LABEL[n.kind]
  const tag = [kind, session].filter(Boolean).join(' ')
  let body = ''
  if (n.kind === 'terminal') body = env.terminals.find((t) => t.id === n.ref)?.title ?? '(터미널 선택)'
  else if (n.kind === 'template') body = env.library.find((p) => p.id === n.ref)?.title ?? '(함수 없음)'
  else if (SPEC_KINDS.includes(n.kind)) {
    const { spec, feature, ac } = specTarget(n, env)
    body =
      n.kind === 'spec'
        ? (spec?.title ?? '(명세 없음)')
        : n.kind === 'feature'
          ? feature
            ? `${feature.id} ${feature.name}`
            : '(기능 없음)'
          : ac && feature
            ? `${feature.id} AC${ac.num} ${ac.text}`
            : '(수용 기준 없음)'
  }
  else if (n.kind === 'task' || n.kind === 'complete') {
    const t = env.tasks.find((x) => x.id === n.ref)
    body = t ? `${t.id} ${t.title}` : n.kind === 'complete' ? '이어진 할 일' : '(할 일 없음)'
  } else if (n.kind === 'skill') body = env.skills.find((s) => s.id === n.ref)?.name ?? '(스킬 없음)'
  else if (n.kind === 'design') {
    const d = env.designs.find((x) => x.id === n.ref)
    body = d ? designLabel(d) : '(설계 없음)'
  }
  else if (n.kind === 'item') {
    try { body = `[${n.index ?? 0}] ${dataValue(draft, n.id, env)}` }
    catch { body = `[${n.index ?? 0}] 원본 리스트 확인` }
  }
  else if (n.kind === 'join') body = '입력을 차례로 이어 붙임'
  else if (n.kind === 'list') {
    const from = draft.edges.filter((e) => e.to === n.id).map((e) => e.from)
    const filled = (n.items ?? []).filter((t) => t.trim())
    body = from.length
      ? `${from.map((id) => nodeName(draft.nodes.find((x) => x.id === id) ?? { id })).join(', ')}에서 받음`
      : filled.length
        ? `${filled[0]}${filled.length > 1 ? ` 외 ${filled.length - 1}개` : ''}`
        : ''
  }
  else if (n.kind === 'start') body = '실행하면 여기서 시작'
  else {
    const from = draft.edges.filter((e) => e.to === n.id).map((e) => e.from)
    body = n.kind === 'text' && from.length ? `${from.map((id) => nodeName(draft.nodes.find((x) => x.id === id) ?? { id })).join(', ')}에서 받음` : n.text
  }
  return { title, tag, body: short(body, 80) || '(비어 있음)' }
}
const nodeLabel = (t: NodeText) => `${t.title}${t.tag ? ` (${t.tag})` : ''}\n${t.body}`

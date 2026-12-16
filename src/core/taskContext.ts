import { sourceKind, type Pipeline, type RunState } from './pipeline'
import type { Domain } from './domain'
import type { Spec } from './spec'
import type { Design } from './design'

/** 상세 동작이나 실행 단계가 가리키는 모델. 찾지 못하면 path가 비고 ref만 남는다. */
export interface ModelRefView {
  ref: string
  domainId?: string
  name: string
  path: string[]
}

/** 세부 동작 하나와 그 동작에 묶인 수용 기준 */
export interface LinkedBehavior {
  name?: string
  condition?: string
  actor?: string
  action?: string
  result?: string
  model?: ModelRefView
  acs: { id: string; text: string }[]
}

export interface LinkedStep {
  action: string
  handler?: string
  operation?: string
  model?: ModelRefView
}

/** 모델을 참조하는 상세 동작과 실행 단계 (모델에서 기능과 구현으로 돌아가는 역링크) */
export interface ModelUse {
  kind: 'behavior' | 'step'
  domainId: string
  /** 기능 ID 또는 설계 ID */
  ownerId: string
  ownerName: string
  /** 이 동작이나 단계가 속한 기능 (기능 페이지로 갈 때 쓴다) */
  featureId?: string
  /** 상세 동작이면 '상세 동작 N', 실행 단계면 'N단계' */
  at: string
  text: string
}

/** 할 일 상세의 연결 문서 한 장. 할 일의 links 값 하나가 한 장이 된다. */
export type LinkedDoc =
  | { kind: 'feature'; link: string; specId: string; domainId: string; path: string[]; featureId: string; name: string; purpose: string; status: string; behaviors: LinkedBehavior[]; /** 모든 수용 기준. 상세 동작에 묶인 것도 함께 있다 */ acs: { id: string; text: string }[]; focusAc?: string; designs: { id: string; title: string }[] }
  | { kind: 'domain'; link: string; domainId: string; path: string[]; role: string; models: string[] }
  | { kind: 'model'; link: string; domainId: string; path: string[]; name: string; conceptKind: string; behavior: string; code: string[]; uses: ModelUse[] }
  | { kind: 'design'; link: string; designId: string; domainId?: string; path: string[]; title: string; summary: string; steps: LinkedStep[] }
  | { kind: 'missing'; link: string }

/** `도메인id/개념 이름`을 소유 경로와 함께 읽는다 */
export function resolveModelRef(domains: Domain[], ref: string | undefined): ModelRefView | undefined {
  if (!ref) return undefined
  const at = ref.indexOf('/')
  const domainId = at > 0 ? ref.slice(0, at) : '', name = at > 0 ? ref.slice(at + 1) : ref
  const domain = domains.find((d) => d.id === domainId && d.model.some((c) => c.name === name))
  return domain ? { ref, domainId: domain.id, name, path: domainPath(domains, domain.id) } : { ref, name, path: [] }
}

export function modelUses(ref: string, specs: Spec[], designs: Design[], domains: Domain[]): ModelUse[] {
  const out: ModelUse[] = []
  for (const s of specs) for (const f of s.features) (f.behaviors ?? []).forEach((b, i) => {
    if (b.model === ref) out.push({ kind: 'behavior', domainId: s.domainId, ownerId: f.id, ownerName: f.name, featureId: f.id, at: `상세 동작 ${i + 1}`, text: b.name || b.action || f.acs.find((a) => a.group === i)?.text || '' })
  })
  for (const d of designs) (d.steps ?? []).forEach((step, i) => {
    if (step.model !== ref) return
    const domainId = domains.find((x) => x.folder === d.folder)?.id
    if (domainId) out.push({ kind: 'step', domainId, ownerId: d.id, ownerName: d.title, ...(d.basedOn[0]?.feature ? { featureId: d.basedOn[0].feature } : {}), at: `${i + 1}단계`, text: step.action })
  })
  return out
}

function domainPath(domains: Domain[], id: string): string[] {
  const byId = new Map(domains.map((d) => [d.id, d]))
  const names: string[] = []
  const seen = new Set<string>()
  for (let cur = byId.get(id); cur && !seen.has(cur.id); cur = cur.parent ? byId.get(cur.parent) : undefined) {
    seen.add(cur.id)
    names.unshift(cur.title)
  }
  return names
}

/** 본문에서 제목과 빈 줄을 건너뛴 첫 문단 */
function firstParagraph(content: string): string {
  const lines: string[] = []
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim()
    if (/^(#|---|\||```|<!--)/.test(line)) { if (lines.length) break; continue }
    if (!line) { if (lines.length) break; continue }
    lines.push(line)
  }
  return lines.join(' ')
}

/**
 * 할 일의 링크를 읽을 수 있는 문서로 바꾼다.
 * 기능 ID, 수용 기준 ID, 도메인 ID, 설계 ID, 모델(`도메인/개념` 또는 프로젝트에서 유일한 개념 이름)을 알아본다.
 */
export function resolveTaskLinks(links: string[], domains: Domain[], specs: Spec[], designs: Design[]): LinkedDoc[] {
  const designsFor = (featureId: string) => designs.filter((d) => d.basedOn.some((b) => b.feature === featureId)).map((d) => ({ id: d.id, title: d.title }))
  const concepts = domains.flatMap((d) => d.model.map((c) => ({ domain: d, concept: c })))
  const out: LinkedDoc[] = []
  for (const link of [...new Set(links.map((l) => l.trim()).filter(Boolean))]) {
    let found: LinkedDoc | undefined
    for (const spec of specs) {
      for (const feature of spec.features) {
        const ac = feature.acs.find((a) => a.id === link)
        if (feature.id !== link && !ac) continue
        found = { kind: 'feature', link, specId: spec.id, domainId: spec.domainId, path: domainPath(domains, spec.domainId), featureId: feature.id, name: feature.name, purpose: feature.purpose, status: feature.status, behaviors: (feature.behaviors ?? []).map((b, i) => ({ ...b, model: resolveModelRef(domains, b.model), acs: feature.acs.filter((a) => a.group === i).map((a) => ({ id: a.id, text: a.text })) })), acs: feature.acs.map((a) => ({ id: a.id, text: a.text })), focusAc: ac?.id, designs: designsFor(feature.id) }
        break
      }
      if (found) break
    }
    const domain = !found && domains.find((d) => d.id === link)
    if (domain) found = { kind: 'domain', link, domainId: domain.id, path: domainPath(domains, domain.id), role: domain.role.trim(), models: domain.model.map((c) => c.name) }
    const design = !found && designs.find((d) => d.id === link)
    if (design) {
      const owner = domains.find((d) => d.folder === design.folder)
      found = { kind: 'design', link, designId: design.id, domainId: owner?.id, path: owner ? domainPath(domains, owner.id) : [], title: design.system ? '시스템 공통 설계' : design.title, summary: firstParagraph(design.content), steps: (design.steps ?? []).map((s) => ({ ...s, model: resolveModelRef(domains, s.model) })) }
    }
    if (!found) {
      const slash = link.lastIndexOf('/')
      const [scope, name] = slash > 0 ? [link.slice(0, slash).trim(), link.slice(slash + 1).trim()] : ['', link]
      const matches = concepts.filter(({ domain: d, concept: c }) => c.name === name && (!scope || d.id === scope || d.title === scope))
      if (matches.length === 1) {
        const { domain: d, concept: c } = matches[0]
        found = { kind: 'model', link, domainId: d.id, path: [...domainPath(domains, d.id), c.name], name: c.name, conceptKind: c.kind, behavior: c.behavior, code: c.code, uses: modelUses(`${d.id}/${c.name}`, specs, designs, domains) }
      }
    }
    out.push(found ?? { kind: 'missing', link })
  }
  return out
}

/**
 * 검수나 시작 응답에 담긴 명세 변경안.
 * 응답 안의 코드 블록 ```orbit-spec 기능ID``` 한 개가 기능 하나의 바뀐 수용 기준 목록이다.
 * 줄마다 `AC번호: 문장`(기존 수용 기준을 고침) 또는 `- 문장`, `+ 문장`(새 수용 기준)을 쓴다.
 */
export interface SpecProposal {
  featureId: string
  acs: { num: number; text: string }[]
}

export function parseSpecProposals(text: string): SpecProposal[] {
  const out: SpecProposal[] = []
  const re = /```orbit-spec[ \t]+([^\s`]+)[^\n]*\n([\s\S]*?)```/g
  for (const m of text.matchAll(re)) {
    const acs: { num: number; text: string }[] = []
    for (const raw of m[2].split(/\r?\n/)) {
      const line = raw.trim()
      if (!line) continue
      const numbered = line.match(/^AC(\d+)\s*[:：]\s*(.+)$/i)
      const added = line.match(/^[-+*]\s+(.+)$/)
      if (numbered) acs.push({ num: Number(numbered[1]), text: numbered[2].trim() })
      else if (added) acs.push({ num: 0, text: added[1].trim() })
      else if (acs.length) acs[acs.length - 1].text += '\n' + line
    }
    if (acs.length) out.push({ featureId: m[1].trim(), acs })
  }
  return out
}

export const TASK_ROLE_LABEL = { review: '검수', start: '시작' } as const

/** 할 일 하나를 받을 수 있는 그래프 입력의 id. 없으면 버튼에 연결할 수 없다. */
export function taskGraphPort(graph: Pipeline | undefined): string {
  if (!graph) throw new Error('작업 그래프를 찾을 수 없습니다')
  if (graph.template) throw new Error('함수는 버튼에 연결할 수 없습니다. 작업 그래프를 고르세요')
  const param = graph.nodes.find((n) => n.kind === 'function-input')?.params?.find((p) => sourceKind(p.type) === 'task')
  if (!param) throw new Error(`"${graph.title}"에는 할 일(Task) 입력이 없습니다. 그래프 입력에 Task 타입을 추가하세요`)
  return param.id
}

/** 실행에서 가장 나중에 나온 출력. 에이전트 응답이나 Print 값이 여기에 담긴다. */
export function finalResponse(state: RunState): { node: string; text: string; at?: string } | undefined {
  const outputs = Object.values(state.nodes).filter((n) => n.output?.trim() || n.structuredOutput)
  const last = outputs.sort((a, b) => (a.outputOrder ?? 0) - (b.outputOrder ?? 0) || (a.outputAt ?? '').localeCompare(b.outputAt ?? '')).at(-1)
  if (!last) return undefined
  const text = last.output?.trim() ? last.output.trim() : JSON.stringify(last.structuredOutput, null, 2)
  return { node: last.name ?? '', text, at: last.outputAt }
}

/** 자료 연결에서 고를 수 있는 값. 이름이나 ID로 찾고 links에는 id를 넣는다. */
export interface LinkOption {
  id: string
  label: string
  kind: string
  /** 작성 화면에서 이 자료를 열 때 쓰는 값: 기능 ID, 도메인 ID, `도메인id/모델`, 설계 ID */
  ref: string
  /** 검색에 함께 쓰는 글 (설명, 상세 동작, 수용 기준, 쓰는 규칙 등). 줄마다 하나 */
  extra?: string
  /** 소유 도메인 경로 */
  path?: string
}

export function taskLinkOptions(domains: Domain[], specs: Spec[], designs: Design[]): LinkOption[] {
  const out: LinkOption[] = []
  // 기능 명세는 기능 단위로 찾는다. 설명, 상세 동작, 수용 기준, 쓰는 규칙까지 검색에 넣는다
  const ruleName = new Map<string, string>()
  for (const s of specs) if (s.role === 'rule') for (const f of s.features) { ruleName.set(f.id, f.name); for (const a of f.acs) ruleName.set(a.id, `${f.name} AC${a.num}`) }
  const featureText = (f: Spec['features'][number]) => [
    f.purpose,
    ...(f.behaviors ?? []).map((b) => [b.name, b.condition, b.actor, b.action, b.result].filter(Boolean).join(', ')),
    ...f.acs.map((a) => `AC${a.num}: ${a.text}`),
    ...(f.uses ?? []).map((u) => ruleName.get(u) ?? '')
  ].filter((x) => x && x.trim()).join('\n')
  for (const s of specs) for (const f of s.features) {
    if (f.status === '폐기') continue
    const path = domainPath(domains, s.domainId).join(' › ')
    out.push({ id: f.id, ref: f.id, label: `${f.name} (${path})`, kind: s.role === 'rule' ? '규칙' : '기능 명세', path, extra: featureText(f) })
  }
  out.sort((a, b) => Number(a.kind === '규칙') - Number(b.kind === '규칙'))
  for (const d of domains) out.push({ id: d.id, ref: d.id, label: domainPath(domains, d.id).join(' › '), kind: '도메인' })
  const names = new Map<string, number>()
  for (const d of domains) for (const c of d.model) names.set(c.name, (names.get(c.name) ?? 0) + 1)
  for (const d of domains) for (const c of d.model) out.push({ id: names.get(c.name) === 1 ? c.name : `${d.id}/${c.name}`, ref: `${d.id}/${c.name}`, label: [...domainPath(domains, d.id), c.name].join(' › '), kind: '모델', extra: c.code.join(' ') })
  for (const d of designs) out.push({ id: d.id, ref: d.id, label: d.system ? '시스템 공통 설계' : d.title, kind: '설계', extra: (d.steps ?? []).map((s) => `${s.action} ${s.handler ?? ''}`).join(' ') })
  return out
}

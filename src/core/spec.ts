import path from 'path'
import type { Ctx } from './workspace'
import { exists, readMd, writeMd, nowIso } from './md'
import { listDomains, descendants, type Domain } from './domain'
import { readRaw, recordChange, requireChange, majorChangesAfter, type ChangeInput, type ChangeSet } from './changes'
import { normalizeEmoji } from './emoji'

export type FeatureStatus = '초안' | '활성' | '폐기'

/**
 * 세부 동작: 기능을 이루는 행동 하나. 어떤 조건에서 무엇을 하면 어떤 결과가 생기는지 쓰고
 * 그 동작을 검수할 수용 기준 여러 개를 묶는다 (AC의 `group`이 동작의 순번).
 * 표에는 수용 기준 문장만 두고, 동작은 명세 머리말의 `behaviors`에 기능 ID별 목록으로 저장한다.
 * `model`은 이 동작에서 읽거나 바꾸는 모델 (`도메인id/개념 이름`).
 */
export interface Behavior {
  name?: string
  condition?: string
  action?: string
  result?: string
  model?: string
}

export const BEHAVIOR_FIELDS = ['name', 'condition', 'action', 'result', 'model'] as const

/**
 * 빈 칸을 버린다. 예전 명세의 주체(`actor`)는 따로 두지 않고 조건 뒤에 괄호로 붙여 옮긴다.
 * 누가 하느냐에 따라 결과가 갈리면 조건에 쓰면 된다.
 */
export function cleanBehavior(b: (Behavior & { actor?: unknown }) | undefined): Behavior | undefined {
  if (!b) return undefined
  const out: Behavior = {}
  for (const key of BEHAVIOR_FIELDS) {
    const v = typeof b[key] === 'string' ? b[key]!.trim() : ''
    if (v) out[key] = v
  }
  const actor = typeof b.actor === 'string' ? b.actor.trim() : ''
  if (actor) out.condition = out.condition ? `${out.condition} (${actor})` : actor
  return Object.keys(out).length ? out : undefined
}

export interface AC {
  id: string
  num: number
  text: string
  /** 이 수용 기준이 속한 세부 동작의 순번 (feature.behaviors의 위치) */
  group?: number
}

export interface Feature {
  id: string
  icon?: string
  name: string
  purpose: string
  acs: AC[]
  status: FeatureStatus
  /** 세부 동작. 수용 기준은 `group`으로 이 목록의 동작에 속한다 */
  behaviors?: Behavior[]
  /** 루트 도메인의 기능이 쓰는 하위 도메인 규칙 (규칙 명세의 기능 ID 또는 AC ID) */
  uses?: string[]
}

/**
 * 명세의 역할. 하위 도메인은 그 도메인이 혼자 지키는 규칙을 적는 '규칙 명세',
 * 루트 도메인은 하위 도메인 규칙을 조정해 이루는 사용자 기능을 적는 '기능 명세'.
 */
export type SpecRole = 'rule' | 'feature'
export const SPEC_LABEL: Record<SpecRole, string> = { rule: '규칙 명세', feature: '기능 명세' }

export interface BasedOn {
  ref: string
  version: number
}

export interface Spec {
  id: string
  domainId: string
  folder: string
  file: string
  title: string
  role: SpecRole
  version: number
  basedOn: BasedOn[]
  features: Feature[]
  acSeq: Record<string, number>
  content: string
}

const HEADER = ['ID', '기능', '목적', '수용 기준', '상태']

function splitRow(line: string): string[] {
  const cells = line.trim().split(/(?<!\\)\|/)
  if (cells.length && cells[0].trim() === '') cells.shift()
  if (cells.length && cells[cells.length - 1].trim() === '') cells.pop()
  return cells.map((c) => c.trim().replace(/\\\|/g, '|'))
}

function cell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
}

export function parseAcs(featureId: string, text: string): AC[] {
  const out: AC[] = []
  for (const part of text.split(/<br\s*\/?>/i)) {
    const m = part.trim().match(/^AC(\d+)\s*:\s*(.*)$/)
    if (m) out.push({ id: `${featureId}-AC${m[1]}`, num: Number(m[1]), text: m[2].trim() })
    // AC로 시작하지 않는 줄은 앞 AC의 다음 줄이다
    else if (out.length) out[out.length - 1].text += '\n' + part.trim()
  }
  return out
}

/** 본문에서 기능 명세 표를 찾아 기능 목록과 표의 줄 범위를 돌려준다. */
export function parseSpecTable(content: string): { features: Feature[]; start: number; end: number } {
  const lines = content.split('\n')
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim()
    if (l.startsWith('|')) {
      const cells = splitRow(l)
      if (cells[0] === 'ID' && cells.includes('수용 기준')) {
        start = i
        break
      }
    }
  }
  if (start < 0) return { features: [], start: -1, end: -1 }
  let end = start + 1
  while (end < lines.length && lines[end].trim().startsWith('|')) end++
  const header = splitRow(lines[start])
  const col = (name: string) => header.indexOf(name)
  const features: Feature[] = []
  for (let i = start + 2; i < end; i++) {
    const c = splitRow(lines[i])
    const id = c[col('ID')]
    if (!id) continue
    const icon = c[col('아이콘')]?.trim()
    features.push({
      id,
      ...(icon ? { icon } : {}),
      name: c[col('기능')] ?? '',
      purpose: (c[col('목적')] ?? '').replace(/<br\s*\/?>/gi, '\n'),
      acs: parseAcs(id, c[col('수용 기준')] ?? ''),
      status: ((c[col('상태')] ?? '초안') as FeatureStatus) || '초안'
    })
  }
  return { features, start, end }
}

export function renderSpecTable(features: Feature[]): string[] {
  const withIcons = features.some((f) => f.icon)
  const header = withIcons ? [HEADER[0], '아이콘', ...HEADER.slice(1)] : HEADER
  const rows = [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`]
  for (const f of features) {
    const acs = f.acs.map((a) => `AC${a.num}: ${a.text}`).join('<br>')
    rows.push(`| ${cell(f.id)} | ${withIcons ? `${cell(f.icon ?? '')} | ` : ''}${cell(f.name)} | ${cell(f.purpose)} | ${cell(acs)} | ${f.status} |`)
  }
  return rows
}

export function replaceSpecTable(content: string, features: Feature[]): string {
  const { start, end } = parseSpecTable(content)
  const lines = content.split('\n')
  const table = renderSpecTable(features)
  if (start < 0) return content.trimEnd() + '\n\n' + table.join('\n') + '\n'
  return [...lines.slice(0, start), ...table, ...lines.slice(end)].join('\n')
}

function specFile(ctx: Ctx, folder: string): string {
  return path.join(ctx.dataRoot, 'domains', folder, 'spec.md')
}

async function loadSpec(ctx: Ctx, domain: Domain): Promise<Spec | null> {
  const file = specFile(ctx, domain.folder)
  const folder = domain.folder
  if (!(await exists(file))) return null
  const { data, content } = await readMd(file)
  const uses: Record<string, string[]> = data.uses ?? {}
  const stored: Record<string, unknown> = data.behaviors && typeof data.behaviors === 'object' ? data.behaviors : {}
  const features = parseSpecTable(content).features.map((f) => ({ ...attachBehaviors(f, stored), ...(uses[f.id]?.length ? { uses: uses[f.id] } : {}) }))
  const role: SpecRole = domain.parent ? 'rule' : 'feature'
  return {
    id: data.id ?? `spec-${folder}`,
    domainId: domain.id,
    folder,
    file,
    title: data.title ?? `${domain.title} ${SPEC_LABEL[role]}`,
    role,
    version: Number(data.version ?? 1),
    basedOn: Array.isArray(data.basedOn) ? data.basedOn.map((b: any) => ({ ref: b.ref, version: Number(b.version) })) : [],
    features,
    acSeq: data.acSeq ?? {},
    content
  }
}

export async function listSpecs(ctx: Ctx, domains?: Domain[]): Promise<Spec[]> {
  const out: Spec[] = []
  for (const d of domains ?? (await listDomains(ctx))) {
    const s = await loadSpec(ctx, d)
    if (s) out.push(s)
  }
  return out
}

export async function getSpec(ctx: Ctx, specId: string): Promise<Spec> {
  const s = (await listSpecs(ctx)).find((x) => x.id === specId)
  if (!s) throw new Error(`기능 명세 표를 찾을 수 없습니다: ${specId}`)
  return s
}

export async function createSpec(ctx: Ctx, domainId: string): Promise<Spec> {
  const domain = (await listDomains(ctx)).find((d) => d.id === domainId)
  if (!domain) throw new Error(`도메인을 찾을 수 없습니다: ${domainId}`)
  if (await exists(specFile(ctx, domain.folder))) throw new Error('이 도메인에는 이미 명세가 있습니다')
  const label = SPEC_LABEL[domain.parent ? 'rule' : 'feature']
  const data = {
    id: `spec-${domain.folder}`,
    kind: 'spec',
    title: `${domain.title} ${label}`,
    basedOn: [{ ref: domain.id, version: domain.version }],
    version: 1,
    status: 'draft'
  }
  const content = `# ${domain.title} ${label}

${domain.parent ? '이 도메인이 혼자 지키는 규칙(조건, 상태 전이, 계산, 불변식)과 수용 기준.' : '하위 도메인의 규칙을 조정해 이루는 사용자 기능과 수용 기준. 기능마다 쓰는 규칙을 참조한다.'}

${renderSpecTable([]).join('\n')}

## 규칙

## 미결정 사항
`
  await writeMd(specFile(ctx, domain.folder), data, content)
  return (await loadSpec(ctx, domain))!
}

export function featureCode(spec: Spec): string {
  const first = spec.features[0]?.id.match(/^(.+)-F\d+$/)
  if (first) return first[1]
  const parts = spec.folder.split('-').filter(Boolean)
  return (parts.length > 1 ? parts.map((p) => p[0]).join('') : spec.folder.slice(0, 2)).toUpperCase()
}

export async function addFeature(ctx: Ctx, specId: string, input: { name: string; purpose?: string }): Promise<Spec> {
  const spec = await getSpec(ctx, specId)
  const code = featureCode(spec)
  // 기능 ID는 프로젝트 전체에서 하나여야 한다. 다른 도메인이 같은 코드를 쓰면 그 번호를 건너뛴다
  const taken = new Set((await listSpecs(ctx)).flatMap((s) => s.features.map((f) => f.id)))
  let n = spec.features.reduce((m, f) => Math.max(m, Number(f.id.match(/-F(\d+)$/)?.[1] ?? 0)), 0) + 1
  while (taken.has(`${code}-F${String(n).padStart(2, '0')}`)) n++
  const id = `${code}-F${String(n).padStart(2, '0')}`
  const features = [...spec.features, { id, name: input.name, purpose: input.purpose ?? '', acs: [], status: '초안' as const }]
  await writeSpecFeatures(ctx, spec, features, spec.version, spec.acSeq)
  return getSpec(ctx, specId)
}

/**
 * 머리말의 세부 동작을 기능에 붙인다. `behaviors[기능 ID]`는 동작 목록이고 각 동작의 `acs`가 묶인 AC ID다.
 * 예전 형식(`behaviors[AC ID]`에 동작 하나)은 수용 기준마다 동작 하나로 읽는다.
 */
export function attachBehaviors(f: Feature, stored: Record<string, unknown>): Feature {
  const behaviors: Behavior[] = []
  const group = new Map<string, number>()
  const list = stored[f.id]
  if (Array.isArray(list)) for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const b = cleanBehavior(item as Behavior) ?? {}
    const acIds = Array.isArray((item as { acs?: unknown }).acs) ? ((item as { acs: unknown[] }).acs.filter((x) => typeof x === 'string') as string[]) : []
    for (const id of acIds) if (!group.has(id)) group.set(id, behaviors.length)
    behaviors.push(b)
  }
  for (const a of f.acs) {
    const legacy = stored[a.id]
    if (group.has(a.id) || !legacy || typeof legacy !== 'object' || Array.isArray(legacy)) continue
    const b = cleanBehavior(legacy as Behavior)
    if (!b) continue
    group.set(a.id, behaviors.length)
    behaviors.push(b)
  }
  const acs = f.acs.map((a) => (group.has(a.id) ? { ...a, group: group.get(a.id)! } : a))
  return behaviors.length ? { ...f, acs, behaviors } : { ...f, acs }
}

/** 기능의 세부 동작을 머리말 형식으로. 내용도 수용 기준도 없는 동작은 버린다 */
export function storedBehaviors(f: Feature): (Behavior & { acs: string[] })[] {
  return (f.behaviors ?? []).flatMap((b, i) => {
    const acs = f.acs.filter((a) => a.group === i).map((a) => a.id)
    const clean = cleanBehavior(b)
    return clean || acs.length ? [{ ...clean, acs }] : []
  })
}

/** 비어 있는 세부 동작을 빼고 수용 기준의 동작 순번을 다시 맞춘다 */
function compactBehaviors(behaviors: Behavior[] | undefined, acs: AC[]): { behaviors: Behavior[]; acs: AC[] } {
  const keep: number[] = []
  ;(behaviors ?? []).forEach((b, i) => { if (cleanBehavior(b) || acs.some((a) => a.group === i)) keep.push(i) })
  return {
    behaviors: keep.map((i) => cleanBehavior(behaviors![i]) ?? {}),
    acs: acs.map((a) => {
      const { group, ...rest } = a
      const at = group === undefined ? -1 : keep.indexOf(group)
      return at >= 0 ? { ...rest, group: at } : rest
    })
  }
}

async function writeSpecFeatures(ctx: Ctx, spec: Spec, features: Feature[], version: number, acSeq: Record<string, number>, basedOn = spec.basedOn) {
  const { data, content } = await readMd(spec.file)
  const uses = Object.fromEntries(features.filter((f) => f.uses?.length).map((f) => [f.id, f.uses]))
  const behaviors = Object.fromEntries(features.flatMap((f) => {
    const list = storedBehaviors(f)
    return list.length ? [[f.id, list]] : []
  }))
  const { uses: _old, behaviors: _oldBehaviors, ...rest } = data
  await writeMd(spec.file, {
    ...rest, version, acSeq, basedOn,
    ...(Object.keys(uses).length ? { uses } : {}),
    ...(Object.keys(behaviors).length ? { behaviors } : {})
  }, replaceSpecTable(content, features))
}

function sameFeature(a: Feature, b: Feature): boolean {
  const bAcs = new Map(b.acs.map((ac) => [ac.num, ac.text]))
  return (
    a.name === b.name &&
    a.purpose === b.purpose &&
    a.status === b.status &&
    (a.uses ?? []).join(',') === (b.uses ?? []).join(',') &&
    a.acs.length === b.acs.length &&
    a.acs.every((x) => bAcs.get(x.num) === x.text)
  )
}

/** 활성 행을 고친 경우 바뀐 기능·AC ID 목록. 초안 행은 기록 없이 고칠 수 있다. */
export function diffActive(oldF: Feature[], newF: Feature[]): string[] {
  const changed: string[] = []
  const newMap = new Map(newF.map((f) => [f.id, f]))
  for (const o of oldF) {
    if (o.status !== '활성') continue
    const n = newMap.get(o.id)
    if (!n) {
      changed.push(o.id)
      continue
    }
    if (sameFeature(o, n)) continue
    changed.push(o.id)
    const oAc = new Map(o.acs.map((a) => [a.num, a]))
    const nAc = new Map(n.acs.map((a) => [a.num, a]))
    for (const [num, a] of oAc) if (!nAc.has(num) || nAc.get(num)!.text !== a.text) changed.push(a.id)
    for (const [num, a] of nAc) if (!oAc.has(num)) changed.push(a.id)
  }
  return changed
}

export async function saveFeatures(
  ctx: Ctx,
  specId: string,
  input: Feature[],
  changeInput?: ChangeInput | null
): Promise<{ spec: Spec; change: ChangeSet | null }> {
  const spec = await getSpec(ctx, specId)
  const acSeq = { ...spec.acSeq }
  const features: Feature[] = input.map((f) => {
    const icon = normalizeEmoji(f.icon)
    let seq = Math.max(acSeq[f.id] ?? 0, ...f.acs.map((a) => a.num || 0), 0)
    const numbered = f.acs
      .filter((a) => a.text.trim())
      .map((a): AC => {
        const num = a.num > 0 ? a.num : ++seq
        const group = typeof a.group === 'number' && a.group >= 0 ? a.group : undefined
        return { id: `${f.id}-AC${num}`, num, text: a.text.trim(), ...(group !== undefined ? { group } : {}) }
      })
    acSeq[f.id] = Math.max(seq, ...numbered.map((a) => a.num), 0)
    const { behaviors, acs } = compactBehaviors(f.behaviors, numbered)
    const uses = spec.role === 'feature' ? [...new Set((f.uses ?? []).map((u) => u.trim()).filter(Boolean))] : []
    return { id: f.id, ...(icon ? { icon } : {}), name: f.name.trim(), purpose: f.purpose.trim(), acs, status: f.status, ...(behaviors.length ? { behaviors } : {}), ...(uses.length ? { uses } : {}) }
  })
  // 루트의 기능은 자기 아래 하위 도메인의 규칙만 쓸 수 있다
  const { ruleSpecs, owner } = await rulesUnder(ctx, spec)
  for (const f of features) for (const u of f.uses ?? []) if (!owner.has(u)) throw new Error(`${f.id}: 찾을 수 없는 규칙입니다: ${u}`)
  // 쓰는 규칙이 있는 규칙 명세는 기준으로 기록한다 (이미 있던 기준 버전은 그대로)
  const basedOn = [
    ...spec.basedOn.filter((b) => !ruleSpecs.some((r) => r.id === b.ref)),
    ...ruleSpecs
      .filter((r) => features.some((f) => f.uses?.some((u) => owner.get(u) === r.id)))
      .map((r) => spec.basedOn.find((b) => b.ref === r.id) ?? { ref: r.id, version: r.version })
  ]
  for (const f of features) {
    if (f.status === '활성' && f.acs.length === 0) {
      throw new Error(`${f.id}: 수용 기준이 1개 이상 있어야 활성으로 바꿀 수 있습니다`)
    }
  }
  const changedIds = diffActive(spec.features, features)
  if (changedIds.length === 0) {
    await writeSpecFeatures(ctx, spec, features, spec.version, acSeq, basedOn)
    return { spec: await getSpec(ctx, specId), change: null }
  }
  const change = requireChange(changeInput)
  const before = await readRaw(spec.file)
  await writeSpecFeatures(ctx, spec, features, spec.version + 1, acSeq, basedOn)
  const recorded = await recordChange(ctx, {
    target: spec.id,
    from: spec.version,
    to: spec.version + 1,
    size: change.size,
    summary: change.summary,
    source: change.source,
    changed: changedIds
  }, { file: spec.file, before, after: await readRaw(spec.file) })
  return { spec: await getSpec(ctx, specId), change: recorded }
}

/** 기능 명세가 쓸 수 있는 규칙 명세(아래 하위 도메인 먼저, 다른 도메인도 포함)와, 규칙 ID(기능, AC) → 그 규칙 명세 id */
export async function rulesUnder(ctx: Ctx, spec: Spec): Promise<{ ruleSpecs: Spec[]; owner: Map<string, string> }> {
  if (spec.role !== 'feature') return { ruleSpecs: [], owner: new Map() }
  const domains = await listDomains(ctx)
  const under = descendants(domains, spec.domainId)
  const others = (await listSpecs(ctx, domains)).filter((s) => s.id !== spec.id)
  const ruleSpecs = [...others.filter((s) => under.has(s.domainId)), ...others.filter((s) => !under.has(s.domainId))]
  const owner = new Map<string, string>()
  for (const r of ruleSpecs) for (const f of r.features) {
    owner.set(f.id, r.id)
    for (const a of f.acs) owner.set(a.id, r.id)
  }
  return { ruleSpecs, owner }
}

/** 규칙 명세의 변경이 이 명세의 기능이 쓰는 규칙을 건드렸는가 (바뀐 항목이 비면 전체가 바뀐 것) */
export function usesTouched(spec: Spec, change: ChangeSet): boolean {
  if (change.changed.length === 0) return true
  const changed = new Set(change.changed)
  return spec.features.some((f) => f.uses?.some((u) => changed.has(u) || changed.has(u.replace(/-AC\d+$/, ''))))
}

export interface StaleReason {
  ref: string
  basedOnVersion: number
  changes: ChangeSet[]
}

export function specStaleness(spec: Spec, changes: ChangeSet[]): StaleReason[] {
  return spec.basedOn
    .map((b) => ({
      ref: b.ref,
      basedOnVersion: b.version,
      // 규칙 명세를 기준으로 삼은 경우 기능이 쓰는 규칙이 바뀐 것만 본다
      changes: majorChangesAfter(changes, b.ref, b.version).filter((c) => !c.target.startsWith('spec-') || usesTouched(spec, c))
    }))
    .filter((r) => r.changes.length > 0)
}

/** 내용은 그대로 두고 기준 버전만 현재 버전으로 올린다. */
export async function reconfirmSpec(ctx: Ctx, specId: string, note: string, onlyRef?: string): Promise<Spec> {
  const spec = await getSpec(ctx, specId)
  const domains = await listDomains(ctx)
  const specs = await listSpecs(ctx, domains)
  const file = spec.file
  const { data, content } = await readMd(file)
  const basedOn = spec.basedOn.map((b) => {
    if (onlyRef && b.ref !== onlyRef) return b
    const v = domains.find((x) => x.id === b.ref)?.version ?? specs.find((x) => x.id === b.ref)?.version
    return v != null ? { ref: b.ref, version: v } : b
  })
  const reconfirmed = [...(Array.isArray(data.reconfirmed) ? data.reconfirmed : []), { at: nowIso(), note }]
  await writeMd(file, { ...data, basedOn, reconfirmed }, content)
  return getSpec(ctx, specId)
}

export { parseAcList, renderAcList } from './acList'

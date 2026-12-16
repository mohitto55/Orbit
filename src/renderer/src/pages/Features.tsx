import { useMemo, useState, type ReactNode } from 'react'
import { api } from '../api'
import type { PageProps } from '../App'
import type { AC, Behavior, Design, Domain, Feature, FeatureStatus, Spec, Task } from '../types'
import { Badge, Empty, askChange, errorToast, toast, useLoad } from '../ui'
import { LiveMarkdownEditor } from '../LiveMarkdownEditor'
import { Markdown } from '../Markdown'
import { MarkdownHelp, ModelPicker, domainPath } from '../Authoring'
import { StepsEditor } from './DesignPanel'
import { parseAcList, renderAcList } from '../../../core/acList'
import { resolveModelRef, type ModelRefView } from '../../../core/taskContext'

/**
 * 기능 목록: 모든 도메인의 기능을 한곳에서 찾고, 기능마다 자기 페이지를 연다.
 * focus는 `기능ID[#탭]`, 새 기능은 `new`. 둘 다 `?task=할일ID`를 붙이면 저장한 기능을 그 할 일에 연결한다.
 */
export type FeatureTab = 'overview' | 'acs' | 'impl' | 'work'
const TABS: [FeatureTab, string][] = [['overview', '개요'], ['acs', '기능 명세'], ['impl', '현재 구현'], ['work', '관련 작업']]

export function featureFocus(focus?: string): { id?: string; tab: FeatureTab; taskId?: string; domainId?: string } {
  const [head, query] = (focus ?? '').split('?')
  const params = new URLSearchParams(query ?? '')
  const [id, tab] = head.split('#')
  return { id: id || undefined, tab: (TABS.some(([t]) => t === tab) ? tab : 'acs') as FeatureTab, taskId: params.get('task') ?? undefined, domainId: params.get('domain') ?? undefined }
}

export default function Features({ refreshKey, go, focus, reloadBadges }: PageProps) {
  const { id, tab, taskId, domainId } = featureFocus(focus)
  const [specs, reloadSpecs] = useLoad(() => api.listSpecs(), [refreshKey])
  const [domains, reloadDomains] = useLoad(() => api.listDomains(), [refreshKey])
  const reload = () => { reloadSpecs(); reloadDomains(); reloadBadges() }
  if (!specs || !domains) return null
  if (id === 'new') return <NewFeature key={domainId ?? ''} specs={specs} domains={domains} taskId={taskId} initialDomain={domainId} go={go} onSaved={reload} />
  if (id) {
    const spec = specs.find((s) => s.features.some((f) => f.id === id))
    const feature = spec?.features.find((f) => f.id === id)
    if (!spec || !feature) return <div className="page"><Empty>기능을 찾을 수 없습니다: {id}</Empty></div>
    return <FeaturePage key={`${feature.id}-${spec.version}`} specs={specs} spec={spec} feature={feature} domains={domains} tab={tab} taskId={taskId} go={go} refreshKey={refreshKey} onSaved={reload} onModelCreated={reloadDomains} />
  }
  return <FeatureList specs={specs} domains={domains} go={go} />
}

/* 목록 */
function FeatureList({ specs, domains, go }: { specs: Spec[]; domains: Domain[]; go: PageProps['go'] }) {
  const [q, setQ] = useState('')
  const [showRetired, setShowRetired] = useState(false)
  // 기능 목록에는 사용자 기능만 둔다. 하위 도메인의 규칙은 그 규칙을 쓰는 기능 안에서 본다
  const ruleName = (id: string) => ruleOf(specs, id)?.rule.name ?? ''
  const rows = specs.filter((s) => s.role === 'feature').flatMap((s) => s.features.map((f) => ({ spec: s, f, path: domainPath(domains, s.domainId) })))
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const shown = rows.filter(({ f, path }) => (showRetired || f.status !== '폐기') && words.every((w) => [f.id, f.name, f.purpose, path.join(' '), ...f.acs.map((a) => a.text), ...(f.behaviors ?? []).map((b) => `${b.name ?? ''} ${b.action ?? ''}`), ...(f.uses ?? []).map(ruleName)].join(' ').toLowerCase().includes(w)))
  const groups = new Map<string, typeof shown>()
  for (const r of shown) groups.set(r.spec.domainId, [...(groups.get(r.spec.domainId) ?? []), r])
  return (
    <div className="page feature-list-page">
      <div className="row between">
        <h2>기능 목록</h2>
        <button className="primary" onClick={() => go('features', 'new')}>+ 기능</button>
      </div>
      <p className="muted">사용자가 하는 행동과 그 결과를 기능 단위로 적습니다. 기능을 열면 상세 동작과 수용 기준, 현재 구현, 관련 작업을 한 페이지에서 봅니다.</p>
      <div className="row feature-list-tools">
        <input type="search" aria-label="기능 검색" placeholder="기능 이름, ID, 수용 기준, 도메인으로 찾기" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="small"><input type="checkbox" checked={showRetired} onChange={(e) => setShowRetired(e.target.checked)} /> 폐기한 기능 보기</label>
      </div>
      {rows.length === 0 && <Empty>아직 기능이 없습니다. <button className="link" onClick={() => go('features', 'new')}>첫 기능을 추가</button>하세요.</Empty>}
      {rows.length > 0 && shown.length === 0 && <Empty>찾는 기능이 없습니다.</Empty>}
      {[...groups.entries()].map(([domainId, list]) => (
        <section key={domainId} className="feature-group">
          <h3 className="small muted">{domainPath(domains, domainId).join(' › ')}</h3>
          <FeatureRows features={list.map((r) => r.f)} go={go} />
        </section>
      ))}
    </div>
  )
}

/** 기능 한 줄씩: 기능 목록과 도메인의 기능 목록 탭이 같은 모양을 쓴다 */
export function FeatureRows({ features, go }: { features: Feature[]; go: PageProps['go'] }) {
  return (
    <ul className="feature-rows">
      {features.map((f) => (
        <li key={f.id}>
          <button className="feature-row" onClick={() => go('features', f.id)} data-feature={f.id}>
            <span className="mono small muted">{f.id}</span>
            <span className="feature-row-name">{f.icon ? `${f.icon} ` : ''}{f.name}</span>
            <span className="feature-row-purpose small muted">{f.purpose}</span>
            <span className="small muted">상세 동작 {f.behaviors?.length ?? 0}개, 수용 기준 {f.acs.length}개</span>
            <Badge kind={f.status === '활성' ? 'pass' : f.status === '폐기' ? 'fail' : 'none'}>{f.status}</Badge>
          </button>
        </li>
      ))}
    </ul>
  )
}

/** 도메인 화면의 기능 목록 탭: 기능 목록과 같은 줄을 보여 주고, 열면 같은 기능 페이지로 간다 */
export function DomainFeatures({ domain, refreshKey, go, children }: { domain: Domain; refreshKey: number; go: PageProps['go']; children?: ReactNode }) {
  const [specs] = useLoad(() => api.listSpecs(), [refreshKey])
  if (!specs) return null
  const features = specs.filter((s) => s.domainId === domain.id).flatMap((s) => s.features).filter((f) => f.status !== '폐기')
  return (
    <div className="domain-features">
      <div className="row between">
        {domain.parent
          ? <p className="muted">{features.length ? `이 하위 도메인의 규칙 ${features.length}개. 규칙은 기능 목록에 따로 나오지 않고, 그 규칙을 쓰는 기능의 기능 명세 탭에서 함께 봅니다.` : '이 하위 도메인에는 아직 규칙이 없습니다.'}</p>
          : <p className="muted">{features.length ? `이 도메인의 기능 ${features.length}개. 기능을 누르면 기능 페이지에서 상세 동작, 수용 기준, 현재 구현을 봅니다.` : '이 도메인에는 아직 기능이 없습니다.'}</p>}
        {!domain.parent && <button className="primary" onClick={() => go('features', `new?domain=${encodeURIComponent(domain.id)}`)}>+ 기능</button>}
      </div>
      {features.length > 0 && <FeatureRows features={features} go={go} />}
      {children}
    </div>
  )
}

/* 새 기능: 도메인과 이름만 정하면 기능 페이지가 열린다 */
function NewFeature({ specs, domains, taskId, initialDomain, go, onSaved }: { specs: Spec[]; domains: Domain[]; taskId?: string; initialDomain?: string; go: PageProps['go']; onSaved: () => void }) {
  // 기능은 최상위 도메인에 둔다. 하위 도메인의 명세는 규칙 명세다
  const live = domains.filter((d) => d.status !== '폐기됨' && !d.parent)
  const [domainId, setDomainId] = useState(() => (initialDomain && live.some((d) => d.id === initialDomain) ? initialDomain : live.find((d) => !d.parent)?.id ?? live[0]?.id ?? ''))
  const [name, setName] = useState('')
  const [purpose, setPurpose] = useState('')
  const [busy, setBusy] = useState(false)
  if (live.length === 0) return <div className="page"><Empty>기능은 도메인에 속합니다. 먼저 <button className="link" onClick={() => go('domains')}>도메인</button>을 만드세요.</Empty></div>
  const owner = specs.find((s) => s.domainId === domainId)
  const save = async () => {
    if (!name.trim()) return toast('기능 이름을 입력해 주세요', 'error')
    setBusy(true)
    try {
      let spec = owner ?? (await api.createSpec(domainId))
      const before = new Set(spec.features.map((f) => f.id))
      spec = await api.addFeature(spec.id, { name: name.trim(), purpose: purpose.trim() })
      const id = spec.features.find((f) => !before.has(f.id))!.id
      if (taskId) {
        const task = (await api.listTasks()).find((t) => t.id === taskId)
        if (task && !task.links.includes(id)) await api.updateTask(taskId, { links: [...task.links, id] })
      }
      onSaved()
      toast(taskId ? '기능을 만들고 할 일에 연결했습니다' : '기능을 만들었습니다')
      go('features', `${id}#acs${taskId ? `?task=${taskId}` : ''}`)
    } catch (e) {
      errorToast(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="page feature-page">
      <h1>새 기능</h1>
      <p className="muted">사용자가 할 수 있게 되는 일을 이름으로 씁니다. 저장하면 기능 페이지가 열리고, 거기서 상세 동작과 수용 기준을 적습니다.</p>
      <div className="feature-new">
        <label>
          <span>기능이 속한 도메인</span>
          <select value={domainId} onChange={(e) => setDomainId(e.target.value)}>
            {live.map((d) => <option key={d.id} value={d.id}>{domainPath(domains, d.id).join(' › ')}</option>)}
          </select>
          <span className="small muted">{owner ? `${owner.title}에 추가합니다.` : '이 도메인에는 아직 명세가 없어 새로 만듭니다.'}</span>
        </label>
        <label>
          <span>기능 이름</span>
          <input value={name} placeholder="예: 이전 방 버전 복원" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} autoFocus />
        </label>
        <label>
          <span>한 줄 설명 (선택)</span>
          <input value={purpose} placeholder="예: 방 관리자가 이전에 저장된 방 버전을 골라 현재 방을 그 상태로 되돌립니다." onChange={(e) => setPurpose(e.target.value)} />
        </label>
        <div className="row">
          <button className="primary" disabled={busy} onClick={save}>기능 만들기</button>
          <button className="ghost" onClick={() => go('features')}>취소</button>
        </div>
      </div>
    </div>
  )
}

/* 기능 페이지 */

/** 편집 중인 상세 동작 하나. 수용 기준은 Markdown 목록으로 한 줄에 하나 */
interface Row { key: string; behavior: Behavior; acs: string; own: string[] }
let rowSeq = 0
const newRow = (): Row => ({ key: `row-${++rowSeq}`, behavior: {}, acs: '', own: [] })

function cleanBehavior(b: Behavior): Behavior | undefined {
  const out: Behavior = {}
  for (const [k, v] of Object.entries(b) as [keyof Behavior, string | undefined][]) if (v?.trim()) out[k] = v.trim()
  return Object.keys(out).length ? out : undefined
}

function toRows(f: Feature): { rows: Row[]; loose: string } {
  const rows = (f.behaviors ?? []).map((b, i) => {
    const own = f.acs.filter((a) => a.group === i)
    return { key: `row-${++rowSeq}`, behavior: { ...b }, acs: renderAcList(own.map((a) => a.text)), own: own.map((a) => a.id) }
  })
  const rest = f.acs.filter((a) => a.group === undefined || !f.behaviors?.[a.group])
  return { rows, loose: renderAcList(rest.map((a) => a.text)) }
}

/**
 * 편집한 상세 동작을 기능의 수용 기준과 동작 목록으로 바꾼다.
 * 원래 있던 수용 기준은 같은 문장이면 그 번호를, 아니면 같은 동작 안의 같은 자리 번호를 이어 쓴다.
 */
export function rowsToFeature(rows: { behavior: Behavior; acs: string; own?: string[] }[], loose: string, original: AC[]): { acs: AC[]; behaviors: Behavior[] } {
  const used = new Set<string>()
  const acs: AC[] = []
  const behaviors: Behavior[] = []
  const take = (texts: string[], own: AC[], group: number | undefined) => {
    const picked = texts.map((text) => {
      const same = original.find((a) => !used.has(a.id) && a.text === text)
      if (same) used.add(same.id)
      return same
    })
    texts.forEach((text, i) => {
      let a = picked[i]
      if (!a) {
        a = own.find((x) => !used.has(x.id))
        if (a) used.add(a.id)
      }
      acs.push({ id: a?.id ?? `draft-ac-${acs.length}`, num: a?.num ?? 0, text, ...(group !== undefined ? { group } : {}) })
    })
  }
  for (const r of rows) {
    const texts = parseAcList(r.acs)
    const b = cleanBehavior(r.behavior)
    if (!b && !texts.length) continue
    const group = behaviors.length
    behaviors.push(b ?? {})
    take(texts, original.filter((a) => r.own?.includes(a.id)), group)
  }
  take(parseAcList(loose), original.filter((a) => a.group === undefined), undefined)
  return { acs, behaviors }
}

async function saveWithChange(specId: string, features: Feature[]) {
  try {
    return await api.saveFeatures(specId, features, null)
  } catch (e) {
    if (!/요약/.test((e as Error).message)) throw e
    const change = await askChange('활성 기능이 바뀌었습니다. 변경을 기록하세요', 'major')
    if (!change) return null
    return api.saveFeatures(specId, features, change)
  }
}

function FeaturePage({ specs, spec, feature, domains, tab, taskId, go, refreshKey, onSaved, onModelCreated }: {
  specs: Spec[]
  spec: Spec
  feature: Feature
  domains: Domain[]
  tab: FeatureTab
  taskId?: string
  go: PageProps['go']
  refreshKey: number
  onSaved: () => void
  onModelCreated: () => void
}) {
  const [designs, reloadDesigns] = useLoad(() => api.listDesigns(), [refreshKey])
  const [tasks] = useLoad(() => api.listTasks(), [refreshKey])
  const initial = useMemo(() => toRows(feature), [feature])
  const [name, setName] = useState(feature.name)
  const [purpose, setPurpose] = useState(feature.purpose)
  const [status, setStatus] = useState<FeatureStatus>(feature.status)
  const [rows, setRows] = useState<Row[]>(initial.rows.length ? initial.rows : [newRow()])
  const [loose, setLoose] = useState(initial.loose)
  const [open, setOpen] = useState<number[]>(() => [0])
  const [busy, setBusy] = useState(false)
  const own = (designs ?? []).filter((d) => d.basedOn.some((b) => b.feature === feature.id))
  const linkedTasks = (tasks ?? []).filter((t) => t.links.some((l) => l === feature.id || l.startsWith(`${feature.id}-AC`)))
  const draft = rowsToFeature(rows, loose, feature.acs)
  const dirty = name.trim() !== feature.name || purpose.trim() !== feature.purpose || status !== feature.status ||
    JSON.stringify(draft) !== JSON.stringify(rowsToFeature(initial.rows, initial.loose, feature.acs))
  const setTab = (t: FeatureTab) => go('features', `${feature.id}#${t}${taskId ? `?task=${taskId}` : ''}`, { replace: true })
  const setRow = (i: number, patch: Partial<Row>) => setRows((all) => all.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const setBehavior = (i: number, patch: Partial<Behavior>) => setRows((all) => all.map((r, j) => (j === i ? { ...r, behavior: { ...r.behavior, ...patch } } : r)))
  const model = (ref?: string) => resolveModelRef(domains, ref)
  const openModel = (target: string) => {
    const found = domains.flatMap((d) => d.model.map((c) => ({ d, c }))).filter(({ d, c }) => c.name === target || `${d.id}/${c.name}` === target)
    if (found.length === 1) go('model', `${found[0].d.id}/${found[0].c.name}`)
    else toast(found.length ? `같은 이름의 모델이 여러 개입니다: ${target}` : `모델을 찾을 수 없습니다: ${target}`, 'error')
  }

  const save = async () => {
    if (!name.trim()) return toast('기능 이름을 입력해 주세요', 'error')
    const missing = rows.findIndex((r) => cleanBehavior(r.behavior) && !parseAcList(r.acs).length)
    if (missing >= 0) return toast(`상세 동작 ${missing + 1}의 수용 기준을 한 줄 이상 적어 주세요`, 'error')
    setBusy(true)
    try {
      const features = spec.features.map((f) => (f.id === feature.id ? { ...f, name: name.trim(), purpose: purpose.trim(), status, acs: draft.acs, behaviors: draft.behaviors } : f))
      const r = await saveWithChange(spec.id, features)
      if (!r) return
      toast('기능 명세를 저장했습니다')
      onSaved()
    } catch (e) {
      errorToast(e)
    } finally {
      setBusy(false)
    }
  }

  // 이 기능이 닿는 모델: 상세 동작과 실행 단계에서 모은다
  const touched = new Map<string, { view: ModelRefView; uses: string[] }>()
  const touch = (ref: string | undefined, use: string) => {
    if (!ref) return
    const cur = touched.get(ref) ?? { view: model(ref)!, uses: [] }
    if (!cur.uses.includes(use)) cur.uses.push(use)
    touched.set(ref, cur)
  }
  rows.forEach((r) => touch(r.behavior.model, '상세 동작'))
  for (const d of own) for (const s of d.steps ?? []) touch(s.model, s.operation || '사용')

  return (
    <div className="page feature-page">
      <nav className="crumbs small" aria-label="경로">
        <button className="link" onClick={() => go('features')}>기능 목록</button>
        {domainPath(domains, spec.domainId).map((p, i, all) => <span key={i}> › {i === all.length - 1 ? <button className="link" onClick={() => go('domains', `${spec.domainId}#spec`)}>{p}</button> : p}</span>)}
        <span> › <span className="mono">{feature.id}</span></span>
      </nav>
      <div className="feature-head">
        <input className="feature-title" aria-label="기능 이름" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="feature-purpose" aria-label="기능 설명" placeholder="한 줄 설명: 누가 무엇을 할 수 있게 되는지" value={purpose} onChange={(e) => setPurpose(e.target.value)} />
        <div className="row feature-meta">
          <select aria-label="기능 상태" value={status} onChange={(e) => setStatus(e.target.value as FeatureStatus)}>
            <option>초안</option><option>활성</option><option>폐기</option>
          </select>
          <span className="small muted">{spec.title}</span>
          {dirty && <span className="small feature-dirty">저장하지 않은 수정이 있습니다</span>}
          <button className="primary" disabled={!dirty || busy} onClick={save}>저장</button>
        </div>
      </div>
      <div className="tabs feature-tabs" role="tablist">
        {TABS.map(([t, label]) => (
          <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
            {label}
            {t === 'impl' && own.length > 0 && <span className="small muted"> {own.reduce((n, d) => n + (d.steps?.length ?? 0), 0)}</span>}
            {t === 'work' && linkedTasks.length > 0 && <span className="small muted"> {linkedTasks.length}</span>}
          </button>
        ))}
      </div>

      {tab === 'overview' && (
        <section className="feature-overview">
          <h3>이 기능이 닿는 도메인</h3>
          {touched.size === 0 ? <p className="small muted">상세 동작이나 현재 구현에서 모델을 연결하면, 그 모델이 속한 도메인 경로가 여기에 보입니다.</p> : (
            <div className="feature-context">
              <OwnershipTree domains={domains} touched={touched} go={go} />
              {own.length > 0 && (
                <aside className="feature-side">
                  <h4>현재 구현</h4>
                  {own.map((d) => (
                    <ol key={d.id} className="context-steps">
                      {(d.steps ?? []).map((s, k) => (
                        <li key={k}>
                          <span>{s.action}</span>
                          {s.model && <span className="small muted"> {resolveModelRef(domains, s.model)?.name}{s.operation ? `, ${s.operation}` : ''}</span>}
                        </li>
                      ))}
                    </ol>
                  ))}
                  <button className="ghost small" onClick={() => setTab('impl')}>현재 구현 탭 열기</button>
                </aside>
              )}
            </div>
          )}
          <h3>상세 동작</h3>
          <ol className="feature-overview-behaviors">
            {draft.behaviors.map((b, i) => <li key={i}><button className="link" onClick={() => { setOpen([i]); setTab('acs') }}>{b.name || b.action || `상세 동작 ${i + 1}`}</button> <span className="small muted">수용 기준 {draft.acs.filter((a) => a.group === i).length}개</span></li>)}
          </ol>
          {draft.behaviors.length === 0 && <p className="small muted">아직 상세 동작이 없습니다. <button className="link" onClick={() => setTab('acs')}>기능 명세 탭</button>에서 추가하세요.</p>}
        </section>
      )}

      {tab === 'acs' && (
        <div className="feature-body">
          <section className="feature-main">
            <div className="row between">
              <h3>상세 동작 <span className="small muted">{rows.length}개</span></h3>
              <MarkdownHelp />
            </div>
            <p className="small muted">사용자나 시스템이 하는 행동 하나가 상세 동작 하나입니다. 동작마다 언제, 누가, 무엇을 하면, 어떤 결과가 생기는지 쓰고, 결과를 확인할 수용 기준을 한 줄에 하나씩 적습니다. 문장 안의 <code>[[모델 이름]]</code>은 모델 페이지로 이어집니다.</p>
            <ol className="feature-behaviors">
              {rows.map((r, i) => {
                const expanded = open.includes(i)
                const count = parseAcList(r.acs).length
                return (
                  <li key={r.key} className={expanded ? 'open' : ''} data-behavior-row={i + 1}>
                    <button className="feature-behavior-head" aria-expanded={expanded} onClick={() => setOpen((o) => (o.includes(i) ? o.filter((x) => x !== i) : [...o, i]))}>
                      <span className="behavior-no">{i + 1}</span>
                      <span className="behavior-title">{r.behavior.name || r.behavior.action || '새 상세 동작'}</span>
                      <span className="small muted">수용 기준 {count}개</span>
                      <span className="chevron" aria-hidden="true">{expanded ? '⌄' : '›'}</span>
                    </button>
                    {expanded && (
                      <div className="feature-behavior-body">
                        {([
                          ['name', '동작 이름', '예: 선택한 설정을 복원한다'],
                          ['condition', '동작 조건', '예: 복원할 버전을 확인하고 복원을 요청한 상태'],
                          ['actor', '주체', '예: 방 관리자'],
                          ['action', '행동', '예: 선택한 [[방 버전 스냅샷]]의 설정, 프롬프트, 대화 트리거를 현재 방에 적용한다'],
                          ['result', '결과', '예: 방이 선택한 버전의 상태로 돌아가고 복원 기록이 남는다']
                        ] as [keyof Behavior, string, string][]).map(([key, label, ph]) => (
                          <label key={key} className="feature-field">
                            <span>{label}</span>
                            <input value={r.behavior[key] ?? ''} placeholder={ph} onChange={(e) => setBehavior(i, { [key]: e.target.value })} />
                          </label>
                        ))}
                        <div className="feature-field">
                          <span>참조 모델</span>
                          <div className="row">
                            <ModelPicker domains={domains} label={`상세 동작 ${i + 1}의 참조 모델`} value={r.behavior.model} defaultDomainId={spec.domainId} onChange={(m) => setBehavior(i, { model: m })} onCreated={onModelCreated} />
                            {r.behavior.model && model(r.behavior.model)?.domainId && <button className="link small" onClick={() => go('model', r.behavior.model!)}>모델 열기</button>}
                          </div>
                        </div>
                        <div className="feature-field">
                          <span>수용 기준</span>
                          <LiveMarkdownEditor label={`상세 동작 ${i + 1}의 수용 기준`} value={r.acs} onChange={(acs) => setRow(i, { acs })} onWiki={openModel} documentPath={spec.file} />
                        </div>
                        <button className="link small feature-remove" onClick={() => { setRows((all) => all.filter((_, j) => j !== i)); setOpen([]) }}>이 상세 동작 삭제</button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ol>
            <button className="ghost small" onClick={() => { setRows((all) => [...all, newRow()]); setOpen([rows.length]) }}>+ 상세 동작</button>
            {loose.trim() && (
              <div className="feature-field feature-loose">
                <span>아직 상세 동작에 넣지 않은 수용 기준</span>
                <LiveMarkdownEditor label="아직 상세 동작에 넣지 않은 수용 기준" value={loose} onChange={setLoose} onWiki={openModel} documentPath={spec.file} />
                <p className="small muted">예전에 적은 수용 기준입니다. 알맞은 상세 동작의 수용 기준으로 옮기면 그 동작의 기준이 됩니다.</p>
              </div>
            )}
            {spec.role === 'feature' && <UsedRules uses={feature.uses ?? []} specs={specs} domains={domains} go={go} />}
            {spec.role === 'rule' && <RuleUsers ruleId={feature.id} specs={specs} domains={domains} go={go} />}
          </section>
          <aside className="feature-side">
            <h4>현재 구현</h4>
            {own.length === 0 ? <p className="small muted">아직 구현 단계를 적지 않았습니다.</p> : own.map((d) => (
              <div key={d.id}>
                <p className="small muted">{d.title}</p>
                <ol className="feature-side-steps">{(d.steps ?? []).map((s, k) => <li key={k}>{s.action}</li>)}</ol>
              </div>
            ))}
            {touched.size > 0 && <>
              <h4>관련 모델</h4>
              <ul className="feature-side-models">{[...touched.entries()].map(([ref, t]) => <li key={ref}>{t.view.domainId ? <button className="link" onClick={() => go('model', ref)}>{t.view.name}</button> : <span className="bad-text">{ref}</span>}</li>)}</ul>
            </>}
            <button className="ghost small" onClick={() => setTab('impl')}>현재 구현 탭 열기</button>
          </aside>
        </div>
      )}

      {tab === 'impl' && (
        <section className="feature-impl">
          <p className="small muted">코드가 이 기능을 어떤 순서로 처리하는지 적습니다. 단계마다 담당 함수와, 그 단계가 읽거나 바꾸는 모델을 연결하면 모델 페이지에서 이 단계로 돌아올 수 있습니다.</p>
          {own.map((d) => <ImplSteps key={d.id} design={d} onSaved={reloadDesigns} />)}
          {own.length === 0 && (
            <button className="primary" onClick={async () => {
              try {
                await api.createDesign(spec.id, feature.id)
                reloadDesigns()
              } catch (e) { errorToast(e) }
            }}>현재 구현 작성</button>
          )}
        </section>
      )}

      {tab === 'work' && (
        <section className="feature-work">
          {linkedTasks.length === 0 && <p className="small muted">이 기능에 연결된 할 일이 없습니다.</p>}
          <ul className="feature-tasks">
            {linkedTasks.map((t: Task) => (
              <li key={t.id}>
                <button className="link" onClick={() => go('tasks', `open:${t.id}`)}>{t.title}</button>
                <span className="small muted"> {t.status}</span>
              </li>
            ))}
          </ul>
          <button className="ghost small" onClick={async () => {
            try {
              const t = await api.createTask({ title: feature.name, body: '', type: 'feature', horizon: '지금', links: [feature.id] } as never) as Task
              go('tasks', `open:${t.id}`)
            } catch (e) { errorToast(e) }
          }}>+ 이 기능으로 할 일 만들기</button>
        </section>
      )}
    </div>
  )
}

function ImplSteps({ design, onSaved }: { design: Design; onSaved: () => void }) {
  return (
    <div className="feature-impl-design">
      <h4>{design.title}</h4>

      <StepsEditor design={{ ...design, stale: [] }} onSaved={onSaved} />
    </div>
  )
}

/** 기능 명세의 수용 기준 Markdown을 읽기 전용으로 보여줄 때 `[[모델]]`을 모델 페이지로 잇는다 */
export function AcText({ source, domains, go }: { source: string; domains: Domain[]; go: PageProps['go'] }) {
  return <Markdown source={source} onWiki={(t) => {
    const hit = domains.flatMap((d) => d.model.map((c) => ({ d, c }))).filter(({ d, c }) => c.name === t || `${d.id}/${c.name}` === t)
    if (hit.length === 1) go('model', `${hit[0].d.id}/${hit[0].c.name}`)
  }} />
}


/**
 * 소유 구조: 기능이 닿는 모델만 도메인, 하위 도메인, 모델 순으로 펼친다.
 * 모델마다 이 기능이 쓰는 방식(상세 동작, 읽기, 저장, 변경)을 붙이고, 관련 없는 하위 도메인은 숫자로만 알린다.
 */
function OwnershipTree({ domains, touched, go }: { domains: Domain[]; touched: Map<string, { view: ModelRefView; uses: string[] }>; go: PageProps['go'] }) {
  const byId = new Map(domains.map((d) => [d.id, d]))
  const chain = (id: string) => {
    const out: string[] = []
    for (let cur = byId.get(id); cur && !out.includes(cur.id); cur = cur.parent ? byId.get(cur.parent) : undefined) out.unshift(cur.id)
    return out
  }
  const onPath = new Set<string>()
  const modelsAt = new Map<string, [string, { view: ModelRefView; uses: string[] }][]>()
  for (const [ref, t] of touched) {
    if (!t.view.domainId) continue
    for (const id of chain(t.view.domainId)) onPath.add(id)
    modelsAt.set(t.view.domainId, [...(modelsAt.get(t.view.domainId) ?? []), [ref, t]])
  }
  const roots = [...onPath].filter((id) => !byId.get(id)?.parent || !onPath.has(byId.get(id)!.parent!))
  const node = (id: string, depth: number): JSX.Element => {
    const d = byId.get(id)!
    const kids = domains.filter((x) => x.parent === id && x.status !== '폐기됨')
    const shown = kids.filter((k) => onPath.has(k.id))
    const hidden = kids.length - shown.length
    return (
      <li key={id} className="tree-domain">
        <div className="tree-domain-name">
          <button className="link" onClick={() => go('domains', id)}>{d.title}</button>
          <span className="small muted">{depth === 0 ? '도메인' : '하위 도메인'}</span>
        </div>
        <ul>
          {(modelsAt.get(id) ?? []).map(([ref, t]) => (
            <li key={ref} className="tree-model">
              <div><button className="link" onClick={() => go('model', ref)}>{t.view.name}</button> <span className="small muted">모델</span></div>
              <div className="row">{t.uses.map((u) => <span key={u} className={`chip small use-${u}`}>{u}</span>)}</div>
            </li>
          ))}
          {shown.map((k) => node(k.id, depth + 1))}
          {hidden > 0 && <li className="small muted tree-hidden">이 기능과 관련 없는 하위 도메인 {hidden}개 숨김</li>}
        </ul>
      </li>
    )
  }
  return (
    <section className="ownership-tree" aria-label="소유 구조">
      <h4>소유 구조 <span className="small muted">도메인 › 하위 도메인 › 모델</span></h4>
      <ul>{roots.map((id) => node(id, 0))}</ul>
    </section>
  )
}
/** 규칙 ID(규칙 또는 그 수용 기준)로 규칙 명세의 한 줄을 찾는다 */
function ruleOf(specs: Spec[], id: string): { spec: Spec; rule: Feature; ac?: AC } | undefined {
  for (const s of specs) {
    if (s.role !== 'rule') continue
    for (const f of s.features) {
      if (f.id === id) return { spec: s, rule: f }
      const ac = f.acs.find((a) => a.id === id)
      if (ac) return { spec: s, rule: f, ac }
    }
  }
  return undefined
}

/** 기능이 따르는 하위 도메인 규칙 (명세의 uses) */
function UsedRules({ uses, specs, domains, go }: { uses: string[]; specs: Spec[]; domains: Domain[]; go: PageProps['go'] }) {
  const found = uses.map((id) => ({ id, hit: ruleOf(specs, id) }))
  return (
    <section className="feature-rules">
      <h3>이 기능이 따르는 규칙 <span className="small muted">{uses.length}개</span></h3>
      {uses.length === 0 ? <p className="small muted">하위 도메인의 규칙을 쓰지 않습니다. 도메인의 기능 목록 탭에서 표로 보기를 열어 쓰는 규칙을 고를 수 있습니다.</p> : (
        <ul className="rule-list">
          {found.map(({ id, hit }) => (
            <li key={id} data-rule={id}>
              {hit ? <>
                <div className="row">
                  <button className="link" onClick={() => go('features', hit.rule.id)}>{hit.rule.name}</button>
                  <span className="mono small muted">{hit.ac ? hit.ac.id : hit.rule.id}</span>
                  <span className="small muted">{domainPath(domains, hit.spec.domainId).join(' › ')}</span>
                </div>
                <ul className="rule-acs">
                  {(hit.ac ? [hit.ac] : hit.rule.acs).map((a) => <li key={a.id}><span className="mono small muted">AC{a.num}</span> <AcText source={a.text} domains={domains} go={go} /></li>)}
                </ul>
              </> : <span className="bad-text small">{id}: 찾을 수 없는 규칙</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/** 규칙 페이지에서: 이 규칙을 쓰는 기능 */
function RuleUsers({ ruleId, specs, domains, go }: { ruleId: string; specs: Spec[]; domains: Domain[]; go: PageProps['go'] }) {
  const users = specs.filter((s) => s.role === 'feature').flatMap((s) => s.features.filter((f) => (f.uses ?? []).some((u) => u === ruleId || u.startsWith(`${ruleId}-AC`))).map((f) => ({ s, f })))
  return (
    <section className="feature-rules">
      <h3>이 규칙을 쓰는 기능 <span className="small muted">{users.length}개</span></h3>
      {users.length === 0 ? <p className="small muted">아직 이 규칙을 쓰는 기능이 없습니다.</p> : (
        <ul className="rule-list">
          {users.map(({ s, f }) => (
            <li key={f.id} className="row">
              <button className="link" onClick={() => go('features', f.id)}>{f.name}</button>
              <span className="mono small muted">{f.id}</span>
              <span className="small muted">{domainPath(domains, s.domainId).join(' › ')}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

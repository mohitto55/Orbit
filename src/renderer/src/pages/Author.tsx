import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { api } from '../api'
import type { PageProps } from '../App'
import type { AC, Behavior, DesignStep, Domain, Feature, Spec, Task } from '../types'
import { CONCEPT_KINDS } from '../types'
import { Empty, askChange, errorToast, toast, useLoad } from '../ui'
import { LiveMarkdownEditor } from '../LiveMarkdownEditor'
import { MarkdownHelp, ModelPath, ModelPicker, domainPath, findModel, modelUses } from '../Authoring'

/**
 * 작성: 할 일에 원하는 결과를 먼저 적고, 이미 있는 자료는 연결하고, 새로 결정한 내용만 문서로 쓴다.
 * focus는 `화면[/대상][?task=할 일 id]`. 할 일이 정해져 있으면 저장한 자료를 그 할 일에 바로 잇는다.
 */
type Section = 'guide' | 'task' | 'link' | 'spec' | 'model' | 'implementation'
const SECTIONS: Section[] = ['guide', 'task', 'link', 'spec', 'model', 'implementation']
const TITLE: Record<Section, string> = { guide: '작성 안내', task: '할 일 작성', link: '자료 연결', spec: '기능 명세 작성', model: '도메인, 모델 작성', implementation: '세부 구현 작성' }

export function authorFocus(section: Section, target?: string, taskId?: string): string {
  return `${section}${target ? `/${target}` : ''}${taskId ? `?task=${encodeURIComponent(taskId)}` : ''}`
}

function parseFocus(focus: string | undefined): { section: Section; target?: string; taskId?: string } {
  const [path, query = ''] = (focus ?? '').split('?')
  const at = path.indexOf('/')
  const head = (at < 0 ? path : path.slice(0, at)) as Section
  const target = at < 0 ? undefined : path.slice(at + 1) || undefined
  const taskId = new URLSearchParams(query).get('task') ?? undefined
  return { section: SECTIONS.includes(head) ? head : 'guide', target, taskId }
}

interface Ctx {
  go: PageProps['go']
  task: Task | undefined
  taskId: string | undefined
  open: (section: Section, target?: string, notice?: string, taskId?: string) => void
  /** 저장한 자료를 할 일에 잇는다. 할 일이 없으면 아무것도 하지 않는다. */
  linkToTask: (link: string) => Promise<boolean>
  refreshKey: number
}

export default function Author({ focus, go, refreshKey }: PageProps) {
  const { section, target, taskId } = parseFocus(focus)
  const [tasks, reloadTasks] = useLoad(() => api.listTasks(), [refreshKey, focus])
  const [notice, setNotice] = useState<{ at: string; text: string } | null>(null)
  const task = tasks?.find((t) => t.id === taskId)
  const here = authorFocus(section, target, taskId)

  const ctx: Ctx = {
    go, task, taskId, refreshKey,
    open: (s, t, text, nextTask = taskId) => {
      const at = authorFocus(s, t, nextTask)
      setNotice(text ? { at, text } : null)
      go('author', at)
    },
    linkToTask: async (link) => {
      if (!taskId) return false
      const current = (await api.listTasks()).find((t) => t.id === taskId)
      if (!current) return false
      if (!current.links.map((l) => l.trim()).includes(link)) await api.updateTask(taskId, { links: [...current.links, link] })
      reloadTasks()
      return true
    }
  }
  const openTasks = (tasks ?? []).filter((t) => t.status !== '완료' && t.status !== '취소')

  const nav = (s: Section, label: string) => (
    <button key={s} className={`tree-item ${section === s ? 'on' : ''}`} aria-current={section === s ? 'page' : undefined} onClick={() => ctx.open(s)}>{label}</button>
  )

  return (
    <div className="split author">
      <nav className="pane-list author-nav" aria-label="작성 공간">
        <h3>작성</h3>
        <label className="author-task-pick">
          <span className="small muted">작성 중인 할 일</span>
          <select aria-label="작성 중인 할 일" value={taskId ?? ''} onChange={(e) => go('author', authorFocus(section, target, e.target.value || undefined))}>
            <option value="">(할 일 없이 작성)</option>
            {task && !openTasks.includes(task) && <option value={task.id}>{task.title}</option>}
            {openTasks.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
          </select>
        </label>
        {nav('guide', '작성 안내')}
        <div className="nav-group">작성</div>
        {nav('task', '할 일')}
        {nav('link', '자료 연결')}
        {nav('spec', '기능 명세')}
        {nav('model', '도메인, 모델')}
        {nav('implementation', '세부 구현')}
        <div className="nav-group">확인</div>
        <button className="tree-item" disabled={!taskId} onClick={() => taskId && go('tasks', `open:${taskId}`)}>작성한 할 일</button>
      </nav>
      <div className="pane-main author-main">
        <div className="author-page">
          {task && section !== 'guide' && section !== 'task' && <p className="author-context small muted">할 일 / {task.title}</p>}
          {notice && notice.at === here && <p className="author-notice" role="status">{notice.text}</p>}
          {section === 'guide' && <Guide ctx={ctx} />}
          {section === 'task' && <TaskForm key={`${taskId ?? 'new'}-${target ?? ''}`} ctx={ctx} example={target === 'example'} />}
          {section === 'link' && <LinkPage ctx={ctx} />}
          {section === 'spec' && <SpecForm key={target ?? 'new'} ctx={ctx} featureId={target} />}
          {section === 'model' && <ModelForm key={target ?? 'new'} ctx={ctx} modelRef={target} />}
          {section === 'implementation' && <ImplementationForm key={target ?? 'new'} ctx={ctx} designId={target} />}
        </div>
      </div>
    </div>
  )
}

function Back({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return <button className="link author-back" onClick={onClick}>← {children}</button>
}

/* 작성 안내 */
function Guide({ ctx }: { ctx: Ctx }) {
  const routes: [Section, string, string][] = [
    ['task', '할 일 작성', '모든 작업의 출발점입니다. 제목과 목표만 있으면 저장됩니다.'],
    ['link', '기존 자료 연결', '"방 버전 스냅샷"처럼 이미 있는 명세, 도메인, 구현이 있으면 새로 쓰지 말고 검색해서 연결합니다.'],
    ['spec', '기능 명세 작성', '사용자가 보게 될 동작이 새로 생기거나 바뀔 때만 씁니다.'],
    ['model', '도메인, 모델 작성', '복원 이력처럼 새로 다뤄야 할 개념이 생겼을 때만 씁니다.'],
    ['implementation', '세부 구현 작성', '코드가 어떤 순서로 모델을 읽고 저장하는지 설명할 때 씁니다. 예를 들어 restore_version()']
  ]
  return (
    <section aria-labelledby="author-guide-title">
      <h1 id="author-guide-title">작성 안내</h1>
      <p className="author-intro">할 일에 원하는 결과를 먼저 적으세요. 이미 정해진 동작과 모델은 검색해서 연결하고, 새로 결정한 내용만 문서에 추가하세요.</p>
      <div className="author-actions">
        <button className="primary" onClick={() => ctx.open('task', undefined, undefined, undefined)}>할 일 작성하기</button>
        <button onClick={() => ctx.open('task', 'example', '복원 예시를 채워 두었어요. 고쳐서 저장해 보세요.', undefined)}>복원 예시로 따라 하기</button>
        {ctx.taskId && <button onClick={() => ctx.open('link')}>이 할 일에 자료 연결</button>}
      </div>
      <h2>처음 작성하는 할 일</h2>
      <p className="muted">목표와 문서 본문은 Markdown으로 작성할 수 있어요. 제목과 목표를 저장하면 할 일을 열어 검수를 요청할 수 있어요. 검수할 기준이 있으면 기존 명세를 연결하세요.</p>
      <dl className="author-example">
        <dt>제목 칸에 쓸 내용</dt><dd>이전 방 버전 복원</dd>
        <dt>목표 칸에 쓸 내용</dt><dd>방 관리자가 저장된 버전을 선택해 현재 방에 다시 적용한다.</dd>
      </dl>
      <h2>다음에 할 일 고르기</h2>
      <ul className="author-routes">
        {routes.map(([s, title, text]) => (
          <li key={s}>
            <button className="link" onClick={() => ctx.open(s)}>{title}</button>
            <p>{text}</p>
          </li>
        ))}
        <li>
          <button className="link" disabled={!ctx.taskId} onClick={() => ctx.taskId && ctx.go('tasks', `open:${ctx.taskId}`)}>작성한 할 일 보기</button>
          <p>연결된 자료를 한 화면에서 확인하고 검수나 시작을 요청합니다.{!ctx.taskId && ' 왼쪽에서 작성 중인 할 일을 고르면 열 수 있습니다.'}</p>
        </li>
      </ul>
    </section>
  )
}

/* 할 일 작성 */
const EXAMPLE_TASK = {
  title: '이전 방 버전 복원',
  goal: ['방 관리자가 **선택한 방 버전**을 현재 방에 다시 적용할 수 있게 한다.', '', '## 확인할 항목', '- [ ] 설정과 프롬프트가 [[방 버전 스냅샷]]과 일치한다.', '- [ ] 대화 트리거도 함께 복원한다.'].join('\n')
}

function TaskForm({ ctx, example = false }: { ctx: Ctx; example?: boolean }) {
  const editing = ctx.task
  const [title, setTitle] = useState(editing?.title ?? (example ? EXAMPLE_TASK.title : ''))
  const [goal, setGoal] = useState(editing?.body ?? (example ? EXAMPLE_TASK.goal : ''))
  const [busy, setBusy] = useState(false)
  const [attaching, setAttaching] = useState(false)
  useEffect(() => { if (editing) { setTitle(editing.title); setGoal(editing.body) } }, [editing?.id])
  const save = async () => {
    if (!title.trim()) return toast('제목을 입력해 주세요', 'error')
    if (!goal.trim()) return toast('목표를 입력해 주세요', 'error')
    setBusy(true)
    try {
      if (editing) {
        await api.updateTask(editing.id, { title: title.trim(), body: goal }, editing.body)
        ctx.open('link', undefined, '할 일을 저장했어요. 기존 자료를 연결하거나 할 일로 돌아가세요.', editing.id)
      } else {
        const created = await api.createTask({ title: title.trim(), body: goal, type: 'feature', horizon: '지금' })
        ctx.open('link', undefined, '할 일을 저장했어요. 기존 자료를 연결하거나 할 일로 돌아가세요.', created.id)
      }
    } catch (e) {
      errorToast(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-labelledby="author-task-title">
      <Back onClick={() => ctx.open('guide')}>작성 안내</Back>
      <h1 id="author-task-title">{editing ? '할 일 수정' : '할 일 작성'}</h1>
      <p className="author-intro">무엇을 왜 하는지만 적습니다. 명세나 모델은 나중에 연결해도 됩니다.</p>
      {editing && <p className="small muted">작성 중인 할 일을 고칩니다. 새 할 일을 쓰려면 왼쪽에서 "(할 일 없이 작성)"을 고르세요.</p>}
      <MarkdownHelp />
      <div className="author-fields">
        <div className="author-field">
          <label htmlFor="author-task-name">제목<span className="req">필수</span></label>
          <input id="author-task-name" value={title} placeholder="예: 이전 방 버전 복원" onChange={(e) => setTitle(e.target.value)} />
          <p className="help">목록에서 알아볼 수 있게 대상과 동작을 함께 적으세요. 예를 들면 '이전 방 버전 복원'이에요.</p>
        </div>
        <div className="author-field">
          <LiveMarkdownEditor label="목표 (필수)" value={goal} onChange={setGoal} documentPath={editing?.file ?? 'tasks/new.md'} onAttachmentBusyChange={setAttaching} />
          <p className="help">누가, 무엇을 할 수 있게 되는지 한두 문장으로 씁니다. 구현 방법은 세부 구현에 적습니다.</p>
        </div>
      </div>
      <div className="author-actions">
        <button className="primary" disabled={busy || attaching} onClick={save}>할 일 저장</button>
      </div>
      <p className="author-next">저장한 뒤 <button className="link" onClick={() => ctx.open('link')}>기존 자료 연결</button>{ctx.taskId && <button className="link" onClick={() => ctx.go('tasks', `open:${ctx.taskId}`)}>작성한 할 일 보기</button>}</p>
    </section>
  )
}

/* 자료 연결 */
function LinkPage({ ctx }: { ctx: Ctx }) {
  const [sources] = useLoad(() => api.authorSources(), [ctx.refreshKey])
  const [query, setQuery] = useState('')
  const linked = new Set((ctx.task?.links ?? []).map((l) => l.trim()))
  const q = query.trim().toLowerCase()
  const results = q ? (sources ?? []).filter((o) => [o.kind, o.label, o.id, o.ref, o.extra ?? ''].join(' ').toLowerCase().includes(q)) : []
  const mine = (sources ?? []).filter((o) => linked.has(o.id) || linked.has(o.ref))
  const toggle = async (id: string, ref: string) => {
    if (!ctx.task) return
    const on = linked.has(id) || linked.has(ref)
    try {
      await api.updateTask(ctx.task.id, { links: on ? ctx.task.links.filter((l) => l.trim() !== id && l.trim() !== ref) : [...ctx.task.links, id] })
      ctx.open('link', undefined, on ? '연결을 해제했어요.' : '연결했어요.')
    } catch (e) {
      errorToast(e)
    }
  }
  const edit = (kind: string, ref: string) => {
    if (kind === '기능 명세') return ctx.open('spec', ref)
    if (kind === '모델') return ctx.open('model', ref)
    if (kind === '설계') return ctx.open('implementation', ref)
    ctx.go('domains', ref)
  }
  const row = (o: NonNullable<typeof sources>[number]) => {
    const on = linked.has(o.id) || linked.has(o.ref)
    return (
      <div key={`${o.kind}:${o.ref}`} className="author-source">
        <div>
          <small>{o.kind}</small>
          <strong>{o.label}</strong>
          <span className="mono small muted">{o.id}</span>
        </div>
        <div className="author-source-actions">
          <button className="link small" onClick={() => edit(o.kind, o.ref)}>{o.kind === '도메인' ? '도메인 열기' : '내용 보기, 수정'}</button>
          {ctx.task && (
            <button className={`small ${on ? 'on' : ''}`} aria-pressed={on} aria-label={`${o.label} ${on ? '연결 해제' : '연결'}`} onClick={() => toggle(o.id, o.ref)}>
              {on ? '연결됨, 해제' : '연결'}
            </button>
          )}
        </div>
      </div>
    )
  }
  return (
    <section aria-labelledby="author-link-title">
      {ctx.taskId ? <Back onClick={() => ctx.go('tasks', `open:${ctx.taskId}`)}>할 일로 돌아가기</Back> : <Back onClick={() => ctx.open('guide')}>작성 안내</Back>}
      <h1 id="author-link-title">자료 연결</h1>
      <p className="author-intro">이미 있는 기능 명세, 도메인, 구현을 찾아 할 일에 연결합니다. 자료는 여러 개 연결할 수 있습니다.</p>
      {!ctx.task && <p className="author-notice">왼쪽에서 작성 중인 할 일을 고르면 찾은 자료를 바로 연결할 수 있어요. 지금은 찾아보고 열기만 할 수 있어요.</p>}
      <div className="author-field">
        <label htmlFor="author-source-query">자료 검색</label>
        <input id="author-source-query" type="search" autoComplete="off" value={query} placeholder="예: 방 버전, 스냅샷, restore_version" onChange={(e) => setQuery(e.target.value)} />
        <p className="help">이름이나 함수명으로 찾습니다. 결과마다 종류와 연결, 해제 동작이 표시됩니다.</p>
      </div>
      <div className="author-sources" aria-live="polite">
        {!q && <p className="muted small">검색어를 입력하면 일치하는 자료가 여기에 표시됩니다.</p>}
        {q && results.length === 0 && <p className="muted">일치하는 자료가 없어요. 아래에서 새 자료를 작성할 수 있어요.</p>}
        {results.slice(0, 40).map(row)}
      </div>
      {ctx.task && (
        <>
          <h2>이 할 일에 연결한 자료 <small>{mine.length}개</small></h2>
          <div className="author-sources">
            {mine.length === 0 ? <p className="muted small">연결된 자료가 아직 없습니다. 할 일만으로도 저장되어 있습니다.</p> : mine.map(row)}
          </div>
        </>
      )}
      <h2>찾는 자료가 없다면</h2>
      <p className="muted">바뀐 부분만 새로 작성하세요. 저장하면 이 할 일에 자동으로 연결됩니다.</p>
      <p className="author-next">
        <button className="link" onClick={() => ctx.open('spec')}>기능 명세 작성</button>
        <button className="link" onClick={() => ctx.open('model')}>도메인, 모델 작성</button>
        <button className="link" onClick={() => ctx.open('implementation')}>세부 구현 작성</button>
      </p>
      {ctx.taskId && <div className="author-actions"><button className="primary" onClick={() => ctx.go('tasks', `open:${ctx.taskId}`)}>할 일로 돌아가기</button></div>}
    </section>
  )
}

/* 기능 명세 작성 */
interface Row { key: string; num: number; id?: string; text: string; behavior: Behavior }
let rowSeq = 0
const newRow = (): Row => ({ key: `row-${++rowSeq}`, num: 0, text: '', behavior: {} })

function cleanBehavior(b: Behavior): Behavior | undefined {
  const out: Behavior = {}
  for (const [k, v] of Object.entries(b) as [keyof Behavior, string | undefined][]) if (v?.trim()) out[k] = v.trim()
  return Object.keys(out).length ? out : undefined
}

async function saveSpecFeatures(spec: Spec, features: Feature[]) {
  try {
    return await api.saveFeatures(spec.id, features, null)
  } catch (e) {
    if (!/요약/.test((e as Error).message)) throw e
    const change = await askChange('활성 기능이 바뀌었습니다. 변경을 기록하세요', 'major')
    if (!change) return null
    return api.saveFeatures(spec.id, features, change)
  }
}

function SpecForm({ ctx, featureId }: { ctx: Ctx; featureId?: string }) {
  const [specs] = useLoad(() => api.listSpecs(), [])
  const [domains, reloadDomains] = useLoad(() => api.listDomains(), [])
  const [taskDocs] = useLoad(() => (ctx.taskId ? api.taskContext(ctx.taskId) : Promise.resolve(null)), [ctx.taskId])
  const existing = useMemo(() => {
    for (const s of specs ?? []) {
      const f = s.features.find((x) => x.id === featureId)
      if (f) return { spec: s, feature: f }
    }
    return null
  }, [specs, featureId])
  const [domainId, setDomainId] = useState('')
  const [name, setName] = useState('')
  const [purpose, setPurpose] = useState('')
  const [rows, setRows] = useState<Row[]>([newRow()])
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (loaded || !specs || !domains) return
    if (existing) {
      setDomainId(existing.spec.domainId)
      setName(existing.feature.name)
      setPurpose(existing.feature.purpose)
      setRows(existing.feature.acs.length ? existing.feature.acs.map((a) => ({ key: a.id, id: a.id, num: a.num, text: a.text, behavior: { ...a.behavior } })) : [newRow()])
    } else {
      const hinted = taskDocs?.docs.find((d) => 'domainId' in d && d.domainId)
      const hint = hinted && 'domainId' in hinted ? hinted.domainId : undefined
      const roots = domains.filter((d) => !d.parent && d.status !== '폐기됨')
      setDomainId(hint ?? roots[0]?.id ?? domains[0]?.id ?? '')
    }
    setLoaded(true)
  }, [specs, domains, existing, taskDocs, loaded])

  if (featureId && specs && !existing) return <Empty>기능을 찾을 수 없습니다: {featureId}</Empty>
  if (!specs || !domains) return null
  if (domains.length === 0) return (
    <section>
      <h1>기능 명세 작성</h1>
      <Empty>기능 명세는 도메인에 속합니다. 먼저 <button className="link" onClick={() => ctx.open('model')}>도메인을 작성</button>하세요.</Empty>
    </section>
  )

  const setRow = (i: number, patch: Partial<Row>) => setRows((all) => all.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const setBehavior = (i: number, patch: Partial<Behavior>) => setRows((all) => all.map((r, j) => (j === i ? { ...r, behavior: { ...r.behavior, ...patch } } : r)))
  const save = async () => {
    if (!name.trim()) return toast('기능 이름을 입력해 주세요', 'error')
    const filled = rows.filter((r) => r.text.trim() || cleanBehavior(r.behavior))
    const missing = filled.findIndex((r) => !r.text.trim())
    if (missing >= 0) return toast(`상세 동작 ${rows.indexOf(filled[missing]) + 1}의 수용 기준을 입력해 주세요`, 'error')
    const acs: AC[] = filled.map((r, i) => {
      const behavior = cleanBehavior(r.behavior)
      return { id: r.id ?? `draft-ac-${i}`, num: r.num, text: r.text.trim(), ...(behavior ? { behavior } : {}) }
    })
    setBusy(true)
    try {
      let spec: Spec, id: string
      if (existing) {
        spec = existing.spec
        id = existing.feature.id
      } else {
        spec = specs.find((s) => s.domainId === domainId) ?? (await api.createSpec(domainId))
        const before = new Set(spec.features.map((f) => f.id))
        spec = await api.addFeature(spec.id, { name: name.trim(), purpose })
        id = spec.features.find((f) => !before.has(f.id))!.id
      }
      const features = spec.features.map((f) => (f.id === id ? { ...f, name: name.trim(), purpose: purpose.trim(), acs } : f))
      const r = await saveSpecFeatures(spec, features)
      if (!r) return
      const linked = await ctx.linkToTask(id)
      if (linked) ctx.open('link', undefined, `${name.trim()} 기능 명세를 저장하고 할 일에 연결했어요.`)
      else ctx.open('spec', id, `${name.trim()} 기능 명세를 저장했어요.`)
    } catch (e) {
      errorToast(e)
    } finally {
      setBusy(false)
    }
  }
  const fields: [keyof Behavior, string, string][] = [
    ['condition', '언제', '저장된 버전이 있을 때'],
    ['actor', '누가', '방 관리자'],
    ['action', '무엇을 하면', '목록에서 이전 버전을 선택해 복원한다'],
    ['result', '어떤 결과가 생기나요?', '선택한 설정이 현재 방에 적용된다']
  ]
  const ownerSpec = specs.find((s) => s.domainId === domainId)
  return (
    <section aria-labelledby="author-spec-title">
      <Back onClick={() => ctx.open('link')}>자료 연결</Back>
      <h1 id="author-spec-title">{existing ? '기능 명세 수정' : '기능 명세 작성'}</h1>
      <p className="author-intro">사용자가 화면에서 확인할 수 있는 결과를 씁니다. 수용 기준은 한 줄에 하나씩 적어 검수 때 하나씩 확인할 수 있게 합니다.</p>
      <MarkdownHelp />
      <div className="author-fields">
        <div className="author-field">
          <label htmlFor="author-spec-domain">기능이 속한 도메인</label>
          <select id="author-spec-domain" value={domainId} disabled={!!existing} onChange={(e) => setDomainId(e.target.value)}>
            {domains.filter((d) => d.status !== '폐기됨').map((d) => <option key={d.id} value={d.id}>{domainPath(domains, d.id).join(' › ')}</option>)}
          </select>
          <p className="help">
            {existing ? `${existing.feature.id}, ${existing.spec.title}` : ownerSpec ? `${ownerSpec.title}에 새 기능으로 추가합니다.` : '이 도메인에는 아직 명세가 없어 저장할 때 새로 만듭니다.'}
          </p>
        </div>
        <div className="author-field">
          <label htmlFor="author-spec-name">기능 이름<span className="req">필수</span></label>
          <input id="author-spec-name" value={name} placeholder="예: 이전 방 버전 복원" onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="author-field">
          <label htmlFor="author-spec-purpose">목적</label>
          <input id="author-spec-purpose" value={purpose} placeholder="예: 방 관리자가 저장된 버전을 골라 현재 방에 다시 적용한다" onChange={(e) => setPurpose(e.target.value)} />
        </div>
      </div>
      <h2>상세 동작</h2>
      <p className="help">각 동작은 언제, 누가, 무엇을 하면, 어떤 결과가 생기는지와 수용 기준으로 씁니다. <em>예</em> 저장된 버전이 있을 때, 방 관리자가, 버전을 선택해 복원하면, 설정과 프롬프트, 트리거가 그 버전으로 바뀐다.</p>
      <div className="author-repeat">
        {rows.map((r, i) => (
          <fieldset key={r.key} className="author-row" data-behavior-row={i + 1}>
            <legend>상세 동작 {i + 1}{r.num > 0 && <span className="mono small muted"> AC{r.num}</span>}</legend>
            <div className="author-grid">
              {fields.map(([key, label, example]) => (
                <label key={key} className="author-field">
                  <span>{label}</span>
                  <input value={r.behavior[key] ?? ''} placeholder={`예: ${example}`} onChange={(e) => setBehavior(i, { [key]: e.target.value })} />
                </label>
              ))}
              <div className="author-field wide">
                <LiveMarkdownEditor label="수용 기준" value={r.text} onChange={(text) => setRow(i, { text })} documentPath={existing?.spec.file ?? ownerSpec?.file ?? ''} />
              </div>
              <div className="author-field wide">
                <span>이 동작에서 참조하는 모델</span>
                <ModelPicker domains={domains} label={`상세 동작 ${i + 1}에서 참조하는 모델`} value={r.behavior.model} defaultDomainId={domainId} onChange={(model) => setBehavior(i, { model })} onCreated={reloadDomains} />
              </div>
            </div>
            {rows.length > 1 && <button className="link small author-remove" onClick={() => setRows((all) => all.filter((_, j) => j !== i))}>동작 삭제</button>}
          </fieldset>
        ))}
      </div>
      <button className="small ghost" onClick={() => setRows((all) => [...all, newRow()])}>상세 동작 추가</button>
      <div className="author-actions">
        <button className="primary" disabled={busy || !loaded} onClick={save}>명세 저장</button>
        {existing && <button className="link" onClick={() => ctx.go('domains', `${existing.spec.domainId}#spec`)}>도메인의 명세 표에서 보기</button>}
      </div>
    </section>
  )
}

/* 도메인, 모델 작성 */
function ModelForm({ ctx, modelRef }: { ctx: Ctx; modelRef?: string }) {
  const [domains, reloadDomains] = useLoad(() => api.listDomains(), [])
  const [specs] = useLoad(() => api.listSpecs(), [])
  const [designs] = useLoad(() => api.listDesigns(), [])
  const existing = domains ? findModel(domains, modelRef) : null
  const concept = existing ? domains!.find((d) => d.id === existing.domainId)?.model.find((c) => c.name === existing.name) : undefined
  const [domainId, setDomainId] = useState('')
  const [name, setName] = useState('')
  const [kind, setKind] = useState('Entity')
  const [behavior, setBehavior] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (loaded || !domains) return
    if (existing && concept) {
      setDomainId(existing.domainId)
      setName(concept.name)
      setKind(concept.kind || 'Entity')
      setBehavior(concept.behavior.replace(/<br\s*\/?>/gi, '\n'))
      setCode(concept.code.join(', '))
    } else {
      setDomainId(domains.find((d) => d.status !== '폐기됨')?.id ?? '')
    }
    setLoaded(true)
  }, [domains, loaded])

  if (!domains) return null
  if (modelRef && !existing) return <Empty>모델을 찾을 수 없습니다: {modelRef}</Empty>
  const live = domains.filter((d) => d.status !== '폐기됨')
  const uses = existing ? modelUses(existing.ref, specs ?? [], designs ?? [], domains) : []

  const save = async () => {
    if (!domainId) return toast('소유 도메인을 고르세요', 'error')
    if (!name.trim()) return toast('모델 이름을 입력해 주세요', 'error')
    setBusy(true)
    try {
      const input = { name, kind, behavior, code: code.split(',').map((c) => c.trim()).filter(Boolean) }
      const r = existing ? await api.updateConcept(existing.domainId, existing.name, input) : await api.addConcept(domainId, input)
      const linked = await ctx.linkToTask(r.ref)
      if (linked) ctx.open('link', undefined, `${name.trim()} 모델을 저장하고 할 일에 연결했어요.`)
      else ctx.open('model', r.ref, `${name.trim()} 모델을 저장했어요.`)
    } catch (e) {
      errorToast(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-labelledby="author-model-title">
      <Back onClick={() => ctx.open('link')}>자료 연결</Back>
      <h1 id="author-model-title">{existing ? '모델 수정' : '도메인, 모델 작성'}</h1>
      <p className="author-intro">모델은 소유 도메인 한 곳에 속합니다. 복원처럼 여러 도메인이 관여해도 소유 경로는 하나만 적고, 다른 도메인의 모델도 해당 기능의 상세 동작이나 구현 단계에서 참조할 수 있습니다. 이미 있는 모델은 <button className="link" onClick={() => ctx.open('link')}>자료 연결</button>에서 찾아 연결하세요.</p>
      <MarkdownHelp />
      {live.length === 0 ? (
        <p className="author-notice">아직 도메인이 없어요. 아래 "도메인만 작성"에서 먼저 도메인을 만드세요.</p>
      ) : (
        <>
          <div className="author-fields">
            <div className="author-field">
              <label htmlFor="author-model-domain">소유 경로</label>
              <select id="author-model-domain" value={domainId} disabled={!!existing} onChange={(e) => setDomainId(e.target.value)}>
                {live.map((d) => <option key={d.id} value={d.id}>{domainPath(domains, d.id).join(' › ')}</option>)}
              </select>
              <p className="help">최상위 도메인부터 하위 도메인까지의 경로입니다. 새 하위 도메인이 필요하면 아래 "도메인만 작성"에서 먼저 만드세요.</p>
            </div>
            <div className="author-grid">
              <div className="author-field">
                <label htmlFor="author-model-name">모델 이름</label>
                <input id="author-model-name" value={name} placeholder="예: 방 버전 스냅샷" onChange={(e) => setName(e.target.value)} />
              </div>
              <div className="author-field">
                <label htmlFor="author-model-kind">종류</label>
                <select id="author-model-kind" value={kind} onChange={(e) => setKind(e.target.value)}>
                  {CONCEPT_KINDS.map((k) => <option key={k}>{k}</option>)}
                </select>
              </div>
            </div>
            <div className="author-field">
              <LiveMarkdownEditor label="책임" value={behavior} onChange={setBehavior} documentPath={domains.find((d) => d.id === domainId)?.file ?? ''} />
              <p className="help">이 모델이 지키는 것을 씁니다. 처리 순서는 세부 구현에 적습니다.</p>
            </div>
            <div className="author-field">
              <label htmlFor="author-model-code">담당 코드 (선택 사항, 쉼표로 구분)</label>
              <input id="author-model-code" className="mono" value={code} placeholder="예: RoomVersionSnapshot" onChange={(e) => setCode(e.target.value)} />
            </div>
          </div>
          {name.trim() && domainId && <p className="small muted">저장 위치: <ModelPath path={domainPath(domains, domainId)} name={name.trim()} /></p>}
          <div className="author-actions">
            <button className="primary" disabled={busy || !loaded} onClick={save}>모델 저장</button>
            {existing && <button className="link" onClick={() => ctx.go('domains', `${existing.domainId}#model`)}>도메인의 모델 탭에서 보기</button>}
          </div>
          {existing && (
            <>
              <h2>이 모델을 참조하는 곳</h2>
              {uses.length === 0 ? <p className="muted small">아직 이 모델을 참조하는 상세 동작이나 실행 단계가 없습니다.</p> : (
                <ul className="author-uses">
                  {uses.map((u) => (
                    <li key={`${u.kind}-${u.ownerId}-${u.at}`}>
                      <button className="link" onClick={() => ctx.open(u.kind === 'behavior' ? 'spec' : 'implementation', u.ownerId)}>{u.kind === 'behavior' ? '기능 명세' : '세부 구현'} {u.ownerName}</button>
                      <span className="small muted"> {u.at}: {u.text}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </>
      )}
      {!existing && <DomainOnly ctx={ctx} domains={domains} open={live.length === 0} onCreated={reloadDomains} />}
    </section>
  )
}

function DomainOnly({ ctx, domains, open, onCreated }: { ctx: Ctx; domains: Domain[]; open: boolean; onCreated: () => void }) {
  const [title, setTitle] = useState('')
  const [parent, setParent] = useState('')
  const [rule, setRule] = useState('')
  const [busy, setBusy] = useState(false)
  const save = async () => {
    if (!title.trim()) return toast('도메인 이름을 입력해 주세요', 'error')
    setBusy(true)
    try {
      const d = await api.createDomain({ title: title.trim(), parent: parent || undefined, subdomainType: 'Supporting', role: rule })
      onCreated()
      const linked = await ctx.linkToTask(d.id)
      const path = [...domainPath(domains, parent), d.title].join(' › ')
      ctx.open(linked ? 'link' : 'model', undefined, linked ? `${path} 도메인을 저장하고 할 일에 연결했어요.` : `${path} 도메인을 저장했어요. 이제 이 도메인에 모델을 작성할 수 있어요.`)
    } catch (e) {
      errorToast(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <details className="author-more" open={open}>
      <summary>도메인만 작성</summary>
      <p className="muted">모델 없이 새 영역만 정의할 때 씁니다.</p>
      <div className="author-fields">
        <div className="author-grid">
          <div className="author-field">
            <label htmlFor="author-domain-parent">상위 도메인</label>
            <select id="author-domain-parent" value={parent} onChange={(e) => setParent(e.target.value)}>
              <option value="">(최상위)</option>
              {domains.map((d) => <option key={d.id} value={d.id}>{domainPath(domains, d.id).join(' › ')}</option>)}
            </select>
          </div>
          <div className="author-field">
            <label htmlFor="author-domain-name">도메인 이름</label>
            <input id="author-domain-name" value={title} placeholder="예: 방 버전과 적용" onChange={(e) => setTitle(e.target.value)} />
          </div>
        </div>
        <div className="author-field">
          <LiveMarkdownEditor label="규칙, 책임" value={rule} onChange={setRule} documentPath="domains/new/domain.md" />
        </div>
      </div>
      <div className="author-actions"><button className="primary" disabled={busy} onClick={save}>도메인 저장</button></div>
    </details>
  )
}

/* 세부 구현 작성 */
function ImplementationForm({ ctx, designId }: { ctx: Ctx; designId?: string }) {
  const [specs] = useLoad(() => api.listSpecs(), [])
  const [designs] = useLoad(() => api.listDesigns(), [])
  const [domains, reloadDomains] = useLoad(() => api.listDomains(), [])
  const [taskDocs] = useLoad(() => (ctx.taskId ? api.taskContext(ctx.taskId) : Promise.resolve(null)), [ctx.taskId])
  const existing = designs?.find((d) => d.id === designId)
  const [featureId, setFeatureId] = useState('')
  const [title, setTitle] = useState('')
  const [steps, setSteps] = useState<(DesignStep & { key: string })[]>([{ key: 's-1', action: '' }])
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const features = (specs ?? []).flatMap((s) => s.features.filter((f) => f.status !== '폐기').map((f) => ({ spec: s, feature: f, design: (designs ?? []).find((d) => d.basedOn.some((b) => b.feature === f.id)) })))

  useEffect(() => {
    if (loaded || !specs || !designs || !domains) return
    if (existing) {
      setTitle(existing.title)
      setFeatureId(existing.basedOn[0]?.feature ?? '')
      setSteps((existing.steps ?? []).length ? existing.steps!.map((s, i) => ({ ...s, key: `s-${i}` })) : [{ key: 's-1', action: '' }])
    } else {
      const fromTask = taskDocs?.docs.find((d) => d.kind === 'feature')
      const hint = fromTask && fromTask.kind === 'feature' ? fromTask.featureId : undefined
      const candidate = features.find((x) => x.feature.id === hint && !x.design) ?? features.find((x) => !x.design)
      setFeatureId(candidate?.feature.id ?? '')
    }
    setLoaded(true)
  }, [specs, designs, domains, taskDocs, loaded])

  if (!specs || !designs || !domains) return null
  if (designId && !existing) return <Empty>세부 구현을 찾을 수 없습니다: {designId}</Empty>
  const picked = features.find((x) => x.feature.id === featureId)
  const ownerDomain = existing ? domains.find((d) => d.folder === existing.folder)?.id : picked?.spec.domainId
  const set = (i: number, patch: Partial<DesignStep>) => setSteps((all) => all.map((s, j) => (j === i ? { ...s, ...patch } : s)))

  const save = async () => {
    const clean = steps.filter((s) => s.action.trim()).map(({ key: _k, ...s }) => s)
    if (!title.trim()) return toast('구현 흐름 이름을 입력해 주세요', 'error')
    if (!existing && !picked) return toast('구현할 기능을 고르세요', 'error')
    if (!existing && picked?.design) return toast('이 기능에는 이미 세부 구현이 있습니다. 자료 연결에서 찾아 수정하세요', 'error')
    setBusy(true)
    try {
      const id = existing ? existing.id : (await api.createDesign(picked!.spec.id, picked!.feature.id)).id
      await api.saveDesignSteps(id, clean, title)
      const linked = await ctx.linkToTask(id)
      if (linked) ctx.open('link', undefined, `${title.trim()} 구현 흐름을 저장하고 할 일에 연결했어요.`)
      else ctx.open('implementation', id, `${title.trim()} 구현 흐름을 저장했어요.`)
    } catch (e) {
      errorToast(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-labelledby="author-impl-title">
      <Back onClick={() => ctx.open('link')}>자료 연결</Back>
      <h1 id="author-impl-title">{existing ? '세부 구현 수정' : '세부 구현 작성'}</h1>
      <p className="author-intro">실제 실행 순서대로 단계를 적고, 각 단계에서 읽거나 바꾸는 모델과 처리하는 함수를 연결합니다.</p>
      <MarkdownHelp />
      <div className="author-fields">
        <div className="author-field">
          <label htmlFor="author-impl-feature">구현할 기능</label>
          <select id="author-impl-feature" value={featureId} disabled={!!existing} onChange={(e) => setFeatureId(e.target.value)}>
            {!existing && <option value="">기능을 고르세요</option>}
            {features.map(({ spec, feature, design }) => (
              <option key={feature.id} value={feature.id} disabled={!existing && !!design}>
                {`${feature.name} (${domainPath(domains, spec.domainId).join(' › ')})${!existing && design ? ', 이미 있음' : ''}`}
              </option>
            ))}
          </select>
          {features.length === 0 && <p className="help">구현할 기능이 없습니다. 먼저 <button className="link" onClick={() => ctx.open('spec')}>기능 명세를 작성</button>하세요.</p>}
        </div>
        <div className="author-field">
          <label htmlFor="author-impl-name">구현 흐름 이름<span className="req">필수</span></label>
          <input id="author-impl-name" value={title} placeholder={picked ? `예: ${picked.feature.name} 흐름` : '예: 복원 흐름'} onChange={(e) => setTitle(e.target.value)} />
        </div>
      </div>
      <h2>실행 단계</h2>
      <p className="help"><em>예</em> 1단계 <code>restore_version()</code>이 방 버전 스냅샷을 읽음, 2단계 방 설정에 적용해 변경, 3단계 복원 결과를 기록.</p>
      <div className="author-repeat">
        {steps.map((s, i) => (
          <fieldset key={s.key} className="author-row" data-step-row={i + 1}>
            <legend>실행 단계 {i + 1}</legend>
            <div className="author-grid">
              <label className="author-field wide">
                <span>이 단계에서 하는 일</span>
                <input value={s.action} placeholder="예: 선택한 스냅샷을 읽는다" onChange={(e) => set(i, { action: e.target.value })} />
              </label>
              <label className="author-field">
                <span>담당 함수 (선택 사항)</span>
                <input className="mono" value={s.handler ?? ''} placeholder="예: RoomConfigService.restore_version()" onChange={(e) => set(i, { handler: e.target.value })} />
              </label>
              <label className="author-field">
                <span>모델 사용 방식</span>
                <select value={s.operation ?? ''} onChange={(e) => set(i, { operation: e.target.value as DesignStep['operation'] })}>
                  <option value="">선택 사항</option>
                  <option>읽기</option>
                  <option>저장</option>
                  <option>변경</option>
                </select>
              </label>
              <div className="author-field wide">
                <span>이 단계의 모델</span>
                <ModelPicker domains={domains} label={`실행 단계 ${i + 1}의 모델`} value={s.model} defaultDomainId={ownerDomain} onChange={(model) => set(i, { model })} onCreated={reloadDomains} />
              </div>
            </div>
            {steps.length > 1 && <button className="link small author-remove" onClick={() => setSteps((all) => all.filter((_, j) => j !== i))}>단계 삭제</button>}
          </fieldset>
        ))}
      </div>
      <button className="small ghost" onClick={() => setSteps((all) => [...all, { key: `s-${Date.now()}`, action: '' }])}>구현 단계 추가</button>
      <div className="author-actions">
        <button className="primary" disabled={busy || !loaded} onClick={save}>구현 흐름 저장</button>
        {ownerDomain && <button className="link" onClick={() => ctx.go('domains', `${ownerDomain}#design`)}>설계 본문은 도메인의 설계 탭에서 쓰기</button>}
      </div>
    </section>
  )
}

import { useEffect, useRef, useState } from 'react'
import { api, on } from '../api'
import type { PageProps } from '../App'
import type { Priority, Task, TaskStatus } from '../types'
import { HORIZONS, PRIORITIES, TASK_STATUSES, TASK_TYPES } from '../types'
import { Badge, Empty, askChange, errorToast, toast, useLoad } from '../ui'
import { LiveMarkdownEditor } from '../LiveMarkdownEditor'
import { Markdown } from '../Markdown'
import { RUN_LABEL, useAutomation } from '../Automation'
import { BehaviorList, NewModelModal } from '../Authoring'
import { parseSpecProposals, taskGraphPort, TASK_ROLE_LABEL, type LinkedDoc, type ModelRefView, type SpecProposal } from '../../../core/taskContext'
import type { RunState } from '../../../core/pipeline'

type Role = keyof typeof TASK_ROLE_LABEL
type TaskRun = Awaited<ReturnType<typeof api.taskRuns>>[number]
const ROLES: Role[] = ['review', 'start']
const isClosed = (t: Task) => t.status === '완료' || t.status === '취소'
const timeOf = (iso: string) => {
  const d = new Date(iso), today = new Date()
  const hm = d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false })
  return d.toDateString() === today.toDateString() ? hm : `${d.getMonth() + 1}월 ${d.getDate()}일 ${hm}`
}

/** 할 일 상세: 제목 아래에서 검수/시작을 실행하고 각 응답을 실행 기록에서 읽는다. 연결 문서는 오른쪽에 한 번씩 보여준다. */
export type TaskFieldValues = { title: string; type: Task['type'] | ''; horizon: Task['horizon'] | ''; priority: Priority; status: TaskStatus; start: string; end: string; due: string }
const fieldsOf = (t?: Partial<Task>, title = ''): TaskFieldValues => ({ title: t?.title ?? title, type: t?.type ?? '', horizon: t?.horizon ?? '', priority: t?.priority ?? '보통', status: t?.status ?? '대기', start: t?.start ?? '', end: t?.end ?? '', due: t?.due ?? '' })
const badRange = (f: TaskFieldValues) => !!f.start && !!f.end && f.start > f.end

/** 할 일의 제목과 속성. 새로 만들 때와 고칠 때 같은 자리, 같은 모양으로 바로 고친다 */
function TaskFields({ value, onChange, id, isNew, onEnter }: { value: TaskFieldValues; onChange: (v: TaskFieldValues) => void; id?: string; isNew?: boolean; onEnter?: () => void }) {
  const set = <K extends keyof TaskFieldValues>(k: K, v: TaskFieldValues[K]) => onChange({ ...value, [k]: v })
  return (
    <div className="task-head">
      <input className="task-title-input" aria-label="제목" placeholder="할 일 제목" autoFocus={isNew} value={value.title} onChange={(e) => set('title', e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') onEnter?.() }} />
      <div className="task-fields">
        {id && <span className="mono small muted">{id}</span>}
        <label className="task-field"><span>유형</span>
          <select aria-label="유형" value={value.type} onChange={(e) => set('type', e.target.value as Task['type'])}>
            {!value.type && <option value="">골라 주세요</option>}
            {TASK_TYPES.map((t) => <option key={t}>{t}</option>)}
          </select>
        </label>
        <label className="task-field"><span>시기</span>
          <select aria-label="시기" value={value.horizon} onChange={(e) => set('horizon', e.target.value as Task['horizon'])}>
            {!value.horizon && <option value="">골라 주세요</option>}
            {HORIZONS.map((h) => <option key={h}>{h}</option>)}
          </select>
        </label>
        <label className="task-field"><span>중요도</span>
          <select aria-label="중요도" value={value.priority} onChange={(e) => set('priority', e.target.value as Priority)}>
            {PRIORITIES.map((p) => <option key={p}>{p}</option>)}
          </select>
        </label>
        {!isNew && <label className="task-field"><span>상태</span>
          <select aria-label="상태" value={value.status} onChange={(e) => set('status', e.target.value as TaskStatus)}>
            {TASK_STATUSES.map((s) => <option key={s}>{s}</option>)}
          </select>
        </label>}
        <label className="task-field"><span>시작일</span><input type="date" aria-label="시작일" value={value.start} max={value.end || undefined} onChange={(e) => set('start', e.target.value)} /></label>
        <label className="task-field"><span>종료일</span><input type="date" aria-label="종료일" value={value.end} min={value.start || undefined} onChange={(e) => set('end', e.target.value)} /></label>
        <label className="task-field"><span>기한</span><input type="date" aria-label="기한 (지나면 알림)" value={value.due} onChange={(e) => set('due', e.target.value)} /></label>
      </div>
      {badRange(value) && <div className="small bad-text">종료일이 시작일보다 빠릅니다</div>}
    </div>
  )
}

/** 할 일 상세: 제목과 속성, 본문을 그 자리에서 고치고, 검수/시작을 실행하고 각 응답을 실행 기록에서 읽는다. 연결 문서는 오른쪽에 한 번씩 보여준다. */
export function TaskDetail({ task, go, onBack, onChanged, onDelete, onCompleted }: { task: Task; go: PageProps['go']; onBack: () => void; onChanged: () => void; onDelete: () => void; onCompleted?: (t: Task) => void }) {
  const automation = useAutomation()
  const [body, setBody] = useState(task.body)
  const [fields, setFields] = useState(() => fieldsOf(task))
  const [saving, setSaving] = useState(false), [attaching, setAttaching] = useState(false)
  const base = useRef(task.body)
  const baseFields = useRef(fieldsOf(task))
  useEffect(() => { if (body === base.current) setBody(task.body); base.current = task.body }, [task.body])
  const incoming = JSON.stringify(fieldsOf(task))
  useEffect(() => { if (JSON.stringify(fields) === JSON.stringify(baseFields.current)) setFields(fieldsOf(task)); baseFields.current = fieldsOf(task) }, [incoming])
  const dirty = body !== base.current || JSON.stringify(fields) !== JSON.stringify(baseFields.current)

  const [context, reloadContext] = useLoad(() => api.taskContext(task.id), [task.id, task.links.join('\n')])
  const [settings, reloadSettings] = useLoad(() => api.getSettings(), [])
  const [graphs] = useLoad(() => api.listPipelines(), [])
  const [runs, reloadRuns] = useLoad(() => api.taskRuns(task.id, 10), [task.id])
  // 가장 최근 응답의 명세 변경안 (기능마다 하나)
  const proposals = new Map<string, SpecProposalFrom>()
  for (const r of runs ?? []) {
    if (r.status !== 'done' || !r.response) continue
    for (const p of parseSpecProposals(r.response.text)) if (!proposals.has(p.featureId)) proposals.set(p.featureId, { ...p, runId: r.runId, role: r.role ? TASK_ROLE_LABEL[r.role] : r.title })
  }
  const [choosing, setChoosing] = useState<Role | null>(null)
  const [starting, setStarting] = useState<Role | null>(null)
  const [open, setOpen] = useState<string | null>(null)

  // 이 할 일을 입력으로 받은 실행이 바뀌면 기록을 다시 읽는다. 진행 중에는 자주 오므로 묶어서 읽는다.
  const reload = useRef(reloadRuns); reload.current = reloadRuns
  useEffect(() => {
    let timer: number | undefined
    const off = on('pipeline-state', (state: RunState) => {
      if (!state.sources?.some((s) => s.kind === 'task' && s.id === task.id) || timer) return
      timer = window.setTimeout(() => { timer = undefined; reload.current() }, 400)
    })
    return () => { off(); window.clearTimeout(timer) }
  }, [task.id])

  const bound = settings?.taskAutomations ?? {}
  const usable = (graphs ?? []).filter((g) => { try { taskGraphPort(g); return true } catch { return false } })
  const graphTitle = (id?: string) => graphs?.find((g) => g.id === id)?.title

  const saveBody = async () => {
    if (!fields.title.trim()) return toast('제목을 입력해 주세요', 'error')
    if (badRange(fields)) return toast('종료일이 시작일보다 빠릅니다', 'error')
    setSaving(true)
    try {
      const wasDone = task.status === '완료'
      const saved = await api.updateTask(task.id, { ...fields, title: fields.title.trim(), type: fields.type as Task['type'], horizon: fields.horizon as Task['horizon'], body }, base.current)
      base.current = saved.body
      baseFields.current = fieldsOf(saved)
      setBody(saved.body)
      setFields(fieldsOf(saved))
      toast('저장했습니다')
      onChanged()
      if (!wasDone && saved.status === '완료') onCompleted?.(saved)
    } catch (e) { errorToast(e) }
    finally { setSaving(false) }
  }

  const run = async (role: Role) => {
    if (!bound[role]) { setChoosing(role); return }
    if (dirty) { toast('고친 내용을 먼저 저장하세요. 저장한 내용으로 실행합니다'); return }
    setStarting(role)
    try {
      const state = await api.runTaskAutomation(task.id, role)
      setOpen(state.runId)
      reloadRuns()
    } catch (e) { errorToast(e) }
    finally { setStarting(null) }
  }

  const bind = async (role: Role, pipelineId: string | null) => {
    try {
      await api.setTaskAutomation(role, pipelineId)
      reloadSettings()
      setChoosing(null)
      if (pipelineId) toast(`${TASK_ROLE_LABEL[role]} 버튼에 "${graphTitle(pipelineId)}"을(를) 연결했습니다`)
    } catch (e) { errorToast(e) }
  }

  const setLinks = async (links: string[], message: string) => {
    try {
      await api.updateTask(task.id, { links })
      toast(message)
      onChanged()
      reloadContext()
    } catch (e) { errorToast(e) }
  }

  const busy = (role: Role) => runs?.some((r) => r.role === role && r.status === 'running')

  return (
    <div className="split task-detail">
      <div className="pane-main">
        <div className="task-detail-body">
          <button className="link small task-back" onClick={onBack}>← 할 일 목록</button>
          <TaskFields value={fields} onChange={setFields} id={task.id} />
          <div className="row task-save-bar">
            {dirty ? <span className="small feature-dirty">저장하지 않은 수정이 있습니다. 저장해야 검수와 시작에 쓰입니다.</span> : <span />}
            <button className="danger ghost small" onClick={() => { if (window.confirm(`"${task.title}" 할 일을 삭제할까요?`)) onDelete() }}>삭제</button>
            <button className="primary" disabled={!dirty || saving || attaching} onClick={saveBody}>저장</button>
          </div>

          <div className="task-actions">
            {ROLES.map((role) => (
              <button key={role} className={role === 'review' ? 'primary' : ''} disabled={isClosed(task) || starting !== null || busy(role)} onClick={() => run(role)} title={bound[role] ? `"${graphTitle(bound[role]) ?? '연결한 그래프'}" 실행` : `${TASK_ROLE_LABEL[role]}에 쓸 작업 그래프를 고릅니다`}>
                {busy(role) ? `${TASK_ROLE_LABEL[role]} 중` : TASK_ROLE_LABEL[role]}
              </button>
            ))}
            <button className="link small" onClick={() => setChoosing(choosing ? null : 'review')}>버튼에 연결할 그래프</button>
          </div>
          {isClosed(task) && <div className="small muted">{task.status}한 할 일은 실행할 수 없습니다.</div>}

          {choosing && (
            <div className="task-binding">
              <div className="seg small">
                {ROLES.map((role) => <button key={role} className={choosing === role ? 'on' : ''} onClick={() => setChoosing(role)}>{TASK_ROLE_LABEL[role]}</button>)}
              </div>
              <p className="small muted">{TASK_ROLE_LABEL[choosing]} 버튼은 이 할 일을 입력으로 넣어 고른 작업 그래프를 실행합니다. 할 일(Task) 입력이 있는 그래프만 고를 수 있습니다.</p>
              {usable.length === 0 ? (
                <Empty>할 일 입력이 있는 작업 그래프가 없습니다. 자동화에서 그래프 입력에 Task 타입을 추가하세요.</Empty>
              ) : (
                <div className="row">
                  <select aria-label={`${TASK_ROLE_LABEL[choosing]}에 연결할 작업 그래프`} value={bound[choosing] ?? ''} onChange={(e) => bind(choosing, e.target.value || null)}>
                    <option value="">연결하지 않음</option>
                    {usable.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
                  </select>
                  <button className="ghost small" onClick={() => setChoosing(null)}>닫기</button>
                </div>
              )}
            </div>
          )}

          <section className="task-section">
            <div className="row between">
              <h3>실행 기록</h3>
              <button className="link small" onClick={() => automation.history({ kind: 'task', id: task.id, title: task.title })}>전체 기록</button>
            </div>
            {runs && runs.length === 0 && <Empty>아직 실행하지 않았습니다. 검수나 시작을 누르면 응답이 여기에 쌓입니다.</Empty>}
            <div className="task-runs">
              {runs?.map((r) => <RunEntry key={r.runId} run={r} open={open === r.runId} onToggle={(v) => setOpen(v ? r.runId : open === r.runId ? null : open)} onInspect={() => automation.inspect(r.runId)} />)}
            </div>
          </section>
          <section className="task-section">
            <LiveMarkdownEditor label="세부 내용" value={body} onChange={setBody} documentPath={task.file} onAttachmentBusyChange={setAttaching} onWiki={(target) => openWiki(target, context?.options, go)} />
          </section>
        </div>
      </div>

      <aside className="pane-side task-docs" aria-label="연결 문서">
        <div className="row between">
          <h3>연결 문서</h3>
        </div>
        <LinkPicker options={context?.options ?? []} linked={task.links} onAdd={(id) => setLinks([...task.links, id], '연결했습니다')} />
        <AuthorLinks taskId={task.id} go={go} onLinked={() => { reloadContext(); onChanged() }} />
        {context && context.docs.length === 0 && <p className="small muted">연결한 기능 명세, 도메인, 모델, 설계가 없습니다. 위에서 이름이나 ID로 찾아 연결하세요.</p>}
        {context?.docs.map((doc, i) => <DocCard key={doc.link} doc={doc} defaultOpen={i === 0} go={go} proposal={doc.kind === 'feature' ? proposals.get(doc.featureId) : undefined} onApplied={() => { reloadContext(); onChanged() }} onUnlink={() => setLinks(task.links.filter((l) => l.trim() !== doc.link), '연결을 해제했습니다')} />)}
      </aside>
    </div>
  )
}

function openWiki(target: string, options: { id: string; kind: string }[] | undefined, go: PageProps['go']) {
  const name = target.split('|')[0].trim()
  void api.listDomains().then((domains) => {
    const hit = domains.find((d) => d.title === name || d.id === name)
    if (hit) return go('domains', hit.id)
    const owner = domains.find((d) => d.model.some((c) => c.name === name))
    if (owner) return go('model', `${owner.id}/${name}`)
    if (options?.some((o) => o.id === name && o.kind === '기능 명세')) return toast(`${name}은(는) 연결 문서에서 읽을 수 있습니다`)
    toast(`"${name}"에 해당하는 도메인이나 모델이 없습니다`)
  }).catch(errorToast)
}

function RunEntry({ run, open, onToggle, onInspect }: { run: TaskRun; open: boolean; onToggle: (open: boolean) => void; onInspect: () => void }) {
  const label = run.role ? `${TASK_ROLE_LABEL[run.role]} 응답` : run.title
  const status = run.waiting && run.status === 'running' ? '대기' : RUN_LABEL[run.status]
  const kind = run.status === 'done' ? 'pass' : run.status === 'failed' ? 'fail' : run.status === 'running' ? 'review' : ''
  const first = run.response?.text.split('\n').find((l) => l.trim())?.replace(/^[#>*\-\s]+/, '')
  const line = run.status === 'running' ? `${run.stage || '준비 중'} (${run.done}/${run.total})` : first ?? run.message ?? '응답이 없습니다'
  return (
    <details className="task-run" open={open} onToggle={(e) => { const v = (e.currentTarget as HTMLDetailsElement).open; if (v !== open) onToggle(v) }}>
      <summary>
        <span className="row">
          <strong>{label}</strong>
          <span className="small muted">{timeOf(run.started)}</span>
          <Badge kind={kind}>{status}</Badge>
          {run.role && <span className="small muted">{run.title}</span>}
        </span>
        <span className="task-run-line">{line}</span>
      </summary>
      <div className="task-run-body">
        {run.response ? <Markdown source={run.response.text} /> : <p className="small muted">{run.status === 'running' ? '응답을 기다리는 중입니다.' : run.message ?? '이 실행은 응답을 남기지 않았습니다.'}</p>}
        <button className="link small" onClick={onInspect}>실행 자세히 보기</button>
      </div>
    </details>
  )
}

type LinkChoice = { id: string; label: string; kind: string; extra?: string; path?: string }
const LINK_KINDS = ['전체', '기능 명세', '규칙', '도메인', '모델', '설계'] as const

/**
 * 연결할 자료 찾기. 기능 명세는 기능 단위로 찾고, 기능의 설명, 상세 동작, 수용 기준, 쓰는 규칙 문장으로도 찾는다.
 * 빈 칸에 들어가면 기능 목록을 먼저 보여 준다.
 */
function LinkPicker({ options, linked, onAdd }: { options: LinkChoice[]; linked: string[]; onAdd: (id: string) => void }) {
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<(typeof LINK_KINDS)[number]>('전체')
  const [open, setOpen] = useState(false)
  const taken = new Set(linked.map((l) => l.trim()))
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const pool = options.filter((o) => !taken.has(o.id) && (kind === '전체' || o.kind === kind))
  const scored = words.length
    ? pool.map((o) => {
      const head = `${o.id} ${o.label}`.toLowerCase()
      const lines = (o.extra ?? '').split('\n')
      if (!words.every((w) => head.includes(w) || lines.some((l) => l.toLowerCase().includes(w)))) return null
      const inHead = words.every((w) => head.includes(w))
      const hit = inHead ? undefined : lines.find((l) => words.some((w) => l.toLowerCase().includes(w)))
      return { o, hit, score: (inHead ? 0 : 1) + (o.kind === '기능 명세' ? 0 : 0.5) }
    }).filter((x): x is NonNullable<typeof x> => !!x).sort((a, b) => a.score - b.score)
    : open ? pool.filter((o) => kind !== '전체' || o.kind === '기능 명세').map((o) => ({ o, hit: undefined, score: 0 })) : []
  const matches = scored.slice(0, 10)
  const pick = (id: string) => { onAdd(id); setQuery('') }
  return (
    <div className="task-link-picker" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false) }}>
      <input value={query} onFocus={() => setOpen(true)} onChange={(e) => setQuery(e.target.value)} placeholder="기능 이름, 수용 기준 문장, 도메인, 모델로 찾기" aria-label="연결할 자료 찾기" onKeyDown={(e) => { if (e.key === 'Enter' && matches[0]) pick(matches[0].o.id); if (e.key === 'Escape') setOpen(false) }} />
      {(open || words.length > 0) && (
        <div className="task-link-kinds" role="group" aria-label="찾을 자료 종류">
          {LINK_KINDS.map((k) => <button key={k} className={`chip small${kind === k ? ' on' : ''}`} aria-pressed={kind === k} onClick={() => setKind(k)}>{k}</button>)}
        </div>
      )}
      {matches.length > 0 && (
        <ul className="task-link-options" role="listbox">
          {matches.map(({ o, hit }) => (
            <li key={`${o.kind}:${o.id}`}>
              <button className="ghost" onClick={() => pick(o.id)}>
                <span className="small muted">{o.kind}</span>
                <span>{o.path ? o.label.replace(` (${o.path})`, '') : o.label}{o.path && <span className="small muted"> {o.path}</span>}</span>
                <span className="mono small muted">{o.id}</span>
                {hit && <span className="small muted task-link-hit">{hit}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {words.length > 0 && matches.length === 0 && <div className="small muted">일치하는 자료가 없습니다. 아래에서 바뀐 부분만 새로 작성하세요.</div>}
      {words.length === 0 && open && matches.length === 0 && <div className="small muted">아직 기능이 없습니다.</div>}
    </div>
  )
}

/**
 * 찾는 자료가 없을 때 새로 쓰는 곳. 작성 화면에서 저장하면 이 할 일에 자동으로 연결되고 자료 연결로 돌아온다.
 */
/** 찾는 자료가 없을 때: 새 기능은 기능 페이지로, 새 모델은 그 자리에서 만들어 이 할 일에 잇는다 */
function AuthorLinks({ taskId, go, onLinked }: { taskId: string; go: PageProps['go']; onLinked: () => void }) {
  const [domains, reloadDomains] = useLoad(() => api.listDomains(), [])
  const [creating, setCreating] = useState(false)
  return (
    <div className="task-author">
      <span className="small muted">찾는 자료가 없다면</span>
      <div className="row">
        <button className="link small" onClick={() => go('features', `new?task=${encodeURIComponent(taskId)}`)}>새 기능 명세</button>
        <button className="link small" disabled={!domains?.length} onClick={() => setCreating(true)}>새 모델</button>
      </div>
      {creating && domains && (
        <NewModelModal domains={domains} onClose={() => setCreating(false)} onCreated={async (ref) => {
          setCreating(false)
          reloadDomains()
          try {
            const task = (await api.listTasks()).find((t) => t.id === taskId)
            if (task && !task.links.includes(ref)) await api.updateTask(taskId, { links: [...task.links, ref] })
            toast('모델을 만들고 할 일에 연결했습니다')
            onLinked()
          } catch (e) { errorToast(e) }
        }} />
      )}
    </div>
  )
}

function ModelLink({ model, go }: { model: ModelRefView; go: PageProps['go'] }) {
  if (!model.domainId) return <span className="small bad-text" title="모델 표에서 찾지 못했습니다">{model.ref} (없는 모델)</span>
  return (
    <button className="link small" onClick={() => go('model', model.ref)} title={[...model.path, model.name].join(' › ')}>
      {model.name}
    </button>
  )
}

const KIND_LABEL: Record<LinkedDoc['kind'], string> = { feature: '기능 명세', domain: '도메인', model: '모델', design: '설계', missing: '찾을 수 없음' }

function Path({ parts }: { parts: string[] }) {
  return <p className="task-doc-path">{parts.map((p, i) => <span key={i}>{i > 0 && <span className="sep" aria-hidden>›</span>}{p}</span>)}</p>
}

function DocCard({ doc, defaultOpen, go, onUnlink, proposal, onApplied }: { doc: LinkedDoc; defaultOpen: boolean; go: PageProps['go']; onUnlink: () => void; proposal?: SpecProposalFrom; onApplied: () => void }) {
  const name = doc.kind === 'feature' ? doc.name : doc.kind === 'domain' ? doc.path.at(-1) ?? doc.link : doc.kind === 'model' ? doc.name : doc.kind === 'design' ? doc.title : doc.link
  const kind = doc.kind === 'feature' ? `${KIND_LABEL.feature} ${doc.featureId}` : KIND_LABEL[doc.kind]
  return (
    <details className={`task-doc ${doc.kind}`} open={defaultOpen}>
      <summary><span className="small muted">{kind}</span><span className="task-doc-name">{name}</span></summary>
      <div className="task-doc-body">
        {doc.kind === 'feature' && <>
          <Path parts={doc.path} />
          {doc.purpose && <p>{doc.purpose}</p>}
          <h4>상세 동작과 수용 기준</h4>
          {doc.acs.length === 0 && doc.behaviors.length === 0 ? <p className="small muted">수용 기준이 없습니다.</p> : (
            <BehaviorList
              items={doc.behaviors}
              loose={doc.acs.filter((a) => !doc.behaviors.some((b) => b.acs.some((x) => x.id === a.id)))}
              go={go}
              focusAc={doc.focusAc}
            />
          )}
          {proposal ? <SpecChange doc={doc} proposal={proposal} onApplied={onApplied} /> : <ProposalFormat doc={doc} />}
          {doc.designs.length > 0 && <><h4>현재 구현</h4><ul className="task-acs">{doc.designs.map((d) => <li key={d.id}>{d.title}</li>)}</ul></>}
          <div className="row"><button className="link small" onClick={() => go('features', doc.featureId)}>기능 페이지 열기</button>{doc.designs.length > 0 && <button className="link small" onClick={() => go('features', `${doc.featureId}#impl`)}>현재 구현 열기</button>}</div>
        </>}
        {doc.kind === 'domain' && <>
          <Path parts={doc.path} />
          {doc.role && <Markdown source={doc.role.split(/\n\s*\n/)[0]} className="small" />}
          {doc.models.length > 0 && <><h4>모델</h4><p>{doc.models.join(', ')}</p></>}
          <button className="link small" onClick={() => go('domains', doc.domainId)}>도메인 열기</button>
        </>}
        {doc.kind === 'model' && <>
          <h4>소유 위치</h4>
          <Path parts={doc.path} />
          {doc.conceptKind && <p className="small muted">{doc.conceptKind}</p>}
          {doc.behavior && <Markdown source={doc.behavior.replace(/<br\s*\/?>/gi, '\n\n')} className="small" />}
          <h4>참조하는 곳</h4>
          {doc.uses.length === 0 ? <p className="small muted">이 모델을 참조하는 상세 동작이나 실행 단계가 없습니다.</p> : (
            <ul className="task-acs">{doc.uses.map((u) => (
              <li key={`${u.kind}-${u.ownerId}-${u.at}`}>
                <button className="link small" onClick={() => (u.featureId ? go('features', `${u.featureId}#${u.kind === 'behavior' ? 'acs' : 'impl'}`) : go('domains', `${u.domainId}#design`))}>{u.ownerName}</button>
                <span className="small muted"> {u.at}: {u.text}</span>
              </li>
            ))}</ul>
          )}
          <button className="link small" onClick={() => go('model', `${doc.domainId}/${doc.name}`)}>모델 열기</button>
        </>}
        {doc.kind === 'design' && <>
          {doc.path.length > 0 && <Path parts={doc.path} />}
          {doc.summary && <p>{doc.summary}</p>}
          {doc.steps.length > 0 && <>
            <h4>실행 단계</h4>
            <ol className="task-steps">{doc.steps.map((s, i) => (
              <li key={i}>
                <span>{s.action}</span>
                {(s.model || s.handler) && (
                  <span className="small muted task-step-meta">
                    {s.model && <><ModelLink model={s.model} go={go} />{s.operation ? ` ${s.operation}` : ''}</>}
                    {s.handler && <code>{s.handler}</code>}
                  </span>
                )}
              </li>
            ))}</ol>
          </>}
          <button className="link small" onClick={() => go('domains', doc.domainId ? `${doc.domainId}#design` : undefined)}>설계 열기</button>
        </>}
        {doc.kind === 'missing' && <p className="small muted">"{doc.link}"에 해당하는 기능, 도메인, 모델, 설계가 없습니다. 이름이 바뀌었으면 연결을 해제하고 다시 연결하세요.</p>}
        <button className="link small task-unlink" onClick={onUnlink}>연결 해제</button>
      </div>
    </details>
  )
}

type SpecProposalFrom = SpecProposal & { runId: string; role: string }
type FeatureDoc = Extract<LinkedDoc, { kind: 'feature' }>

/**
 * 명세 변경안: 검수나 시작 응답이 제안한 수용 기준을 지금 명세와 나란히 보여주고, 반영하면 명세에 저장한다.
 * 변경안은 바뀐 뒤의 수용 기준 전체 목록이다. 번호가 같은 수용 기준은 상세 동작을 그대로 둔다.
 */
function SpecChange({ doc, proposal, onApplied }: { doc: FeatureDoc; proposal: SpecProposalFrom; onApplied: () => void }) {
  const key = `orbit:spec-change:${proposal.runId}:${proposal.featureId}`
  const [hidden, setHidden] = useState(() => localStorage.getItem(key) ?? '')
  const [busy, setBusy] = useState(false)
  const num = (id: string) => Number(id.match(/-AC(\d+)$/)?.[1] ?? 0)
  const before = doc.acs.map((a) => ({ num: num(a.id), text: a.text }))
  const same = before.length === proposal.acs.length && before.every((a, i) => a.num === proposal.acs[i].num && a.text === proposal.acs[i].text)
  if (same || hidden) return hidden === 'applied' ? <p className="small muted spec-change-done">{proposal.role} 응답의 명세 변경을 반영했습니다.</p> : null
  const changed = new Set(proposal.acs.filter((a) => a.num === 0 || before.find((b) => b.num === a.num)?.text !== a.text).map((a) => `${a.num}:${a.text}`))
  const removed = before.filter((b) => !proposal.acs.some((a) => a.num === b.num))
  const apply = async () => {
    setBusy(true)
    try {
      const spec = (await api.listSpecs()).find((s) => s.id === doc.specId)
      const feature = spec?.features.find((f) => f.id === doc.featureId)
      if (!spec || !feature) throw new Error('기능 명세를 찾을 수 없습니다')
      const acs = proposal.acs.map((a, i) => {
        const old = a.num > 0 ? feature.acs.find((x) => x.num === a.num) : undefined
        return old ? { ...old, text: a.text } : { id: `proposal-${i}`, num: 0, text: a.text }
      })
      const features = spec.features.map((f) => (f.id === feature.id ? { ...f, acs } : f))
      let r = await api.saveFeatures(spec.id, features, null).catch(async (e: Error) => {
        if (!/요약/.test(e.message)) throw e
        const change = await askChange(`${proposal.role} 응답의 명세 변경 반영`, 'major')
        return change ? api.saveFeatures(spec.id, features, change) : null
      })
      if (!r) return
      localStorage.setItem(key, 'applied'); setHidden('applied')
      toast('명세에 반영했습니다')
      onApplied()
    } catch (e) {
      errorToast(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="spec-change" aria-label="명세 변경안">
      <h4>명세 변경안 <span className="small muted">{proposal.role} 응답</span></h4>
      <div className="spec-change-cols">
        <div>
          <span className="small muted">지금</span>
          <ol>{before.map((a) => <li key={a.num} className={removed.includes(a) ? 'removed' : ''}><span className="mono small muted">AC{a.num}</span> <Markdown source={a.text} className="small" /></li>)}</ol>
        </div>
        <div>
          <span className="small muted">바뀐 뒤</span>
          <ol>{proposal.acs.map((a, i) => <li key={i} className={changed.has(`${a.num}:${a.text}`) ? 'added' : ''}><span className="mono small muted">{a.num ? `AC${a.num}` : '새 기준'}</span> <Markdown source={a.text} className="small" /></li>)}</ol>
        </div>
      </div>
      <div className="row">
        <button className="primary small" disabled={busy} onClick={apply}>반영</button>
        <button className="link small" onClick={() => { localStorage.setItem(key, 'dismissed'); setHidden('dismissed') }}>반영하지 않음</button>
      </div>
    </div>
  )
}
/** 검수나 시작 그래프가 명세 변경을 제안하는 형식. 그래프의 지시문에 붙여 쓴다. */
function ProposalFormat({ doc }: { doc: FeatureDoc }) {
  const num = (id: string) => id.match(/-AC(\d+)$/)?.[1] ?? '0'
  const sample = ['```orbit-spec ' + doc.featureId, ...doc.acs.map((a) => `AC${num(a.id)}: ${a.text.replace(/\n/g, ' ')}`), '- 새로 필요한 수용 기준', '```'].join('\n')
  return (
    <details className="spec-change-format">
      <summary className="small muted">응답으로 명세 변경 받기</summary>
      <p className="small muted">검수나 시작 그래프의 응답에 아래 블록이 있으면 이 카드에 지금과 바뀐 뒤를 나란히 보여주고 반영 버튼을 띄웁니다. 블록에는 바뀐 뒤의 수용 기준 전체를 적고, 새 기준은 - 로 시작합니다.</p>
      <pre className="small">{sample}</pre>
      <button className="link small" onClick={() => navigator.clipboard.writeText(sample).then(() => toast('형식을 복사했습니다'), errorToast)}>형식 복사</button>
    </details>
  )
}
/** 새 할 일: 상세와 같은 화면에서 제목, 속성, 본문, 연결 문서를 쓰고 만든다 */
export function NewTask({ title = '', body: initialBody = '', source, documentPath, onBack, onCreate }: {
  title?: string
  body?: string
  source?: string
  documentPath: string
  onBack: () => void
  onCreate: (input: { title: string; body: string; type: Task['type']; horizon: Task['horizon']; priority: Priority; start?: string; end?: string; due?: string; links: string[] }) => Promise<void>
}) {
  const [fields, setFields] = useState(() => fieldsOf(undefined, title))
  const [body, setBody] = useState(initialBody)
  const [links, setLinks] = useState<string[]>([])
  const [attaching, setAttaching] = useState(false), [busy, setBusy] = useState(false)
  const [options] = useLoad(() => api.authorSources(), [])
  const ready = !!fields.title.trim() && !!fields.type && !!fields.horizon && !badRange(fields) && !attaching
  const create = async () => {
    if (!ready || busy) return
    setBusy(true)
    try {
      await onCreate({ title: fields.title.trim(), body, type: fields.type as Task['type'], horizon: fields.horizon as Task['horizon'], priority: fields.priority, start: fields.start || undefined, end: fields.end || undefined, due: fields.due || undefined, links })
    } catch (e) { errorToast(e) }
    finally { setBusy(false) }
  }
  const labelOf = (id: string) => options?.find((o) => o.id === id)
  return (
    <div className="split task-detail task-new">
      <div className="pane-main">
        <div className="task-detail-body">
          <button className="link small task-back" onClick={onBack}>← 할 일 목록</button>
          {source && <div className="small muted">출처: {source}</div>}
          <TaskFields value={fields} onChange={setFields} isNew onEnter={create} />
          <div className="row task-save-bar">
            <span className="small muted">{!fields.type || !fields.horizon ? '유형과 시기를 골라야 Task가 됩니다' : '검수와 시작, 실행 기록은 만든 뒤에 씁니다'}</span>
            <button className="ghost small" onClick={onBack}>취소</button>
            <button className="primary" disabled={!ready || busy} onClick={create}>Task 만들기</button>
          </div>
          <section className="task-section">
            <LiveMarkdownEditor label="세부 내용" value={body} onChange={setBody} documentPath={documentPath} onAttachmentBusyChange={setAttaching} />
          </section>
        </div>
      </div>
      <aside className="pane-side task-docs" aria-label="연결 문서">
        <div className="row between"><h3>연결 문서</h3></div>
        <LinkPicker options={options ?? []} linked={links} onAdd={(id) => setLinks((all) => [...all, id])} />
        {links.length === 0 ? <p className="small muted">함께 연결할 기능, 도메인, 모델, 설계를 찾아 고르세요. 만든 뒤에도 연결할 수 있습니다.</p> : (
          <ul className="task-new-links">
            {links.map((id) => {
              const o = labelOf(id)
              return (
                <li key={id}>
                  <span className="small muted">{o?.kind}</span>
                  <span>{o?.label ?? id}</span>
                  <button className="link small" onClick={() => setLinks((all) => all.filter((l) => l !== id))}>연결 해제</button>
                </li>
              )
            })}
          </ul>
        )}
      </aside>
    </div>
  )
}

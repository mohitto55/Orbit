import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react'
import { api } from '../api'
import type { Domain, Feature, FeatureStatus, Spec } from '../types'
import { AC_LABEL, Badge, Empty, Modal, askChange, errorToast, toast, useLoad } from '../ui'
import { History } from './Domains'
import { RunButton, SourceRuns } from '../Automation'
import { matchesSearch } from '../SourcePicker'
import { EmojiPicker } from '../EmojiPicker'
import { LiveMarkdownEditor } from '../LiveMarkdownEditor'
import { MarkdownHelp, ModelPicker } from '../Authoring'
import type { AC, Behavior } from '../types'

type OrderItem = { featureId: string; acId?: string }
type DropTarget = OrderItem & { position: 'before' | 'after' }
const ORDER_DRAG_TYPE = 'application/x-orbit-spec-order'

function moveItem<T extends { id: string }>(items: T[], id: string, targetId: string, position: DropTarget['position']): T[] {
  const item = items.find((entry) => entry.id === id)
  if (!item || id === targetId || !items.some((entry) => entry.id === targetId)) return items
  const next = items.filter((entry) => entry.id !== id)
  next.splice(next.findIndex((entry) => entry.id === targetId) + (position === 'after' ? 1 : 0), 0, item)
  return next
}

export default function SpecTable({ domain, refreshKey, onChanged }: { domain: Domain; refreshKey: number; onChanged: () => void }) {
  const [specs, reload] = useLoad(() => api.listSpecs(), [refreshKey])
  const spec = specs?.find((s) => s.domainId === domain.id)
  const [status, reloadStatus] = useLoad(() => (spec ? api.specStatus(spec.id) : Promise.resolve(null)), [spec?.id, spec?.version, refreshKey])
  const [designs] = useLoad(() => api.listDesigns(), [refreshKey])
  const [domains, reloadDomains] = useLoad(() => api.listDomains(), [refreshKey])
  const [opened, setOpened] = useState<string[]>([])
  const [rows, setRows] = useState<Feature[]>([])
  const [picking, setPicking] = useState<number | null>(null)
  const [newName, setNewName] = useState('')
  const [showHistory, setShowHistory] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const dragged = useRef<(OrderItem & { specId: string }) | null>(null)
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null)
  const nextDraftAc = useRef(0)
  const [iconFor, setIconFor] = useState<string | null>(null)

  useEffect(() => {
    if (spec) setRows(spec.features.map((f) => ({ ...f, acs: f.acs.map((a) => ({ ...a })) })))
    dragged.current = null
    setDropTarget(null)
  }, [spec?.id, spec?.version, spec?.content])

  if (!specs) return null
  if (!spec) {
    return (
      <Empty>
        이 도메인에는 {domain.parent ? '규칙 명세' : '기능 명세'}가 없습니다.{' '}
        <button
          className="primary"
          onClick={async () => {
            await api.createSpec(domain.id).catch(errorToast)
            reload()
          }}
        >
          {domain.parent ? '규칙 명세' : '기능 명세'} 만들기
        </button>
      </Empty>
    )
  }

  const dirty = JSON.stringify(rows) !== JSON.stringify(spec.features)
  const visible = rows.map((f, i) => ({ f, i })).filter(({ f }) => matchesSearch(query, f.id, f.name, f.purpose, ...f.acs.map((a) => `${a.id} ${a.text}`), ...(f.uses ?? [])))
  const update = (i: number, patch: Partial<Feature>) => setRows((r) => r.map((f, j) => (j === i ? { ...f, ...patch } : f)))

  const move = (source: OrderItem, target: DropTarget) => {
    if (source.acId && target.acId && source.featureId === target.featureId) {
      setRows((all) => all.map((f) => f.id === source.featureId ? { ...f, acs: moveItem(f.acs, source.acId!, target.acId!, target.position) } : f))
    } else if (!source.acId && !target.acId) {
      setRows((all) => moveItem(all, source.featureId, target.featureId, target.position))
    }
  }
  const finishDrag = () => { dragged.current = null; setDropTarget(null) }
  const dropAt = (event: DragEvent<HTMLElement>, target: OrderItem): DropTarget | null => {
    const source = dragged.current
    if (!source || source.specId !== spec.id || (source.acId
      ? !target.acId || source.featureId !== target.featureId || source.acId === target.acId
      : !!target.acId || source.featureId === target.featureId)) return null
    const rect = event.currentTarget.getBoundingClientRect()
    return { ...target, position: event.clientY < rect.top + rect.height / 2 ? 'before' : 'after' }
  }
  const dropProps = (item: OrderItem) => ({
    onDragOver: (event: DragEvent<HTMLElement>) => {
      const target = dropAt(event, item)
      if (!target) return
      event.preventDefault(); event.stopPropagation()
      event.dataTransfer.dropEffect = 'move'
      setDropTarget(target)
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropTarget(null)
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      const source = dragged.current, target = dropAt(event, item)
      if (!source || !target) return
      event.preventDefault(); event.stopPropagation()
      if (event.dataTransfer.getData(ORDER_DRAG_TYPE) === spec.id) move(source, target)
      finishDrag()
    }
  })
  const handleProps = (item: OrderItem) => ({
    draggable: true,
    onDragStart: (event: DragEvent<HTMLButtonElement>) => {
      event.stopPropagation()
      dragged.current = { ...item, specId: spec.id }
      event.dataTransfer.setData(ORDER_DRAG_TYPE, spec.id)
      event.dataTransfer.effectAllowed = 'move'
    },
    onDragEnd: finishDrag,
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
      if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
      event.preventDefault()
      const items = item.acId ? rows.find((f) => f.id === item.featureId)?.acs ?? [] : visible.map(({ f }) => f)
      const up = event.key === 'ArrowUp', target = items[items.findIndex((entry) => entry.id === (item.acId ?? item.featureId)) + (up ? -1 : 1)]
      if (target) move(item, { featureId: item.acId ? item.featureId : target.id, acId: item.acId ? target.id : undefined, position: up ? 'before' : 'after' })
    }
  })
  const dropClass = (item: OrderItem) => dropTarget?.featureId === item.featureId && dropTarget.acId === item.acId ? ` spec-drop-${dropTarget.position}` : ''

  const save = async () => {
    try {
      let r = await api.saveFeatures(spec.id, rows, null).catch(async (e: Error) => {
        if (!/요약/.test(e.message)) throw e
        const change = await askChange('활성 기능이 바뀌었습니다. 변경을 기록하세요', 'major')
        if (!change) return null
        return api.saveFeatures(spec.id, rows, change)
      })
      if (!r) return
      toast(r.review ? `저장했습니다. 확인표시 ${r.review.items.length}개가 생겼습니다` : '저장했습니다')
      reload()
      reloadStatus()
      onChanged()
    } catch (e) {
      errorToast(e)
    }
  }

  const add = async () => {
    if (!newName.trim()) return
    try {
      if (dirty && !await api.confirmAction('저장하지 않은 수정이 사라집니다. 계속할까요?')) return
      await api.addFeature(spec.id, { name: newName })
      setNewName('')
      reload()
    } catch (e) {
      errorToast(e)
    }
  }

  const ownDesigns = (designs ?? []).filter((d) => d.folder === spec.folder)
  // 루트의 기능 명세: 아래 하위 도메인들의 규칙 명세에서 쓰는 규칙을 고른다
  const under = new Set<string>()
  const walk = (id: string) => (domains ?? []).filter((d) => d.parent === id).forEach((d) => (under.add(d.id), walk(d.id)))
  walk(domain.id)
  const ruleSpecs = spec.role === 'feature' ? specs.filter((s) => under.has(s.domainId)) : []
  const ruleName = (id: string) => {
    for (const s of ruleSpecs) {
      for (const f of s.features) {
        const dn = (domains ?? []).find((d) => d.id === s.domainId)?.title ?? ''
        if (f.id === id) return `${dn} ${f.name}`
        const a = f.acs.find((x) => x.id === id)
        if (a) return `${dn} ${f.name} AC${a.num}`
      }
    }
    return null
  }
  const showUses = spec.role === 'feature' && ruleSpecs.length > 0
  const noun = spec.role === 'rule' ? '규칙' : '기능'
  const iconFeature = rows.find((f) => f.id === iconFor)

  return (
    <div>
      <div className="row between">
        <div className="muted small">
          {spec.id} v{spec.version}, 기준: {spec.basedOn.map((b) => `${b.ref} v${b.version}`).join(', ')}
        </div>
        <button className="small ghost" onClick={() => setShowHistory((s) => !s)}>
          {showHistory ? '표 보기' : '변경 이력'}
        </button>
      </div>
      <div className="row">
        <RunButton sources={[{ kind: 'spec', id: spec.id, title: spec.title }]} disabled={dirty} label="명세 전체 그래프로 실행" />
        <RunButton sources={spec.features.filter((f) => selected.includes(f.id)).map((f) => ({ kind: 'feature', id: `${spec.id}#${f.id}`, title: f.name }))} disabled={dirty} label={`선택한 기능 ${selected.length}개 실행`} />
        <SourceRuns source={{ kind: 'spec', id: spec.id, title: spec.title }} />
        {dirty && <span className="small muted">수정한 명세를 저장한 뒤 실행하세요.</span>}
      </div>
      {status && status.stale.length > 0 && (
        <div className="banner warn">
          <div>
            <b>낡음</b>: 기준 버전 이후 도메인에 큰 변경이 있었습니다.
            <ul>
              {status.stale.flatMap((s) => s.changes.map((c) => <li key={c.id}>{`${c.target} v${c.from}→v${c.to}: ${c.summary}`}</li>))}
            </ul>
          </div>
          <button
            onClick={async () => {
              const note = prompt('재확인 사유 (내용은 그대로 두고 기준 버전만 올립니다)', '여전히 유효')
              if (note === null) return
              await api.reconfirmSpec(spec.id, note).catch(errorToast)
              reload()
              onChanged()
            }}
          >
            재확인
          </button>
        </div>
      )}
      {showHistory ? (
        <History target={spec.id} />
      ) : (
        <>
          <MarkdownHelp />
          <div className="row">
            <input type="search" aria-label="명세 내 기능 검색" placeholder="기능명·ID·목적·수용 기준 검색" value={query} onChange={(e) => setQuery(e.target.value)} />
            <span className="small muted" role="status">{visible.length} / {rows.length}개</span>
            <span className="small muted">⠿ 손잡이를 끌어 순서를 바꾸고 표 저장으로 적용</span>
          </div>
          <table className="table spec">
            <thead>
              <tr>
                <th><input type="checkbox" aria-label="보이는 기능 전체 선택" checked={visible.length > 0 && visible.every(({ f }) => selected.includes(f.id))} onChange={(e) => setSelected(e.target.checked ? [...new Set([...selected, ...visible.map(({ f }) => f.id)])] : selected.filter((id) => !visible.some(({ f }) => f.id === id)))} /></th>
                <th style={{ width: 90 }}>ID</th>
                <th style={{ width: 140 }}>{noun}</th>
                <th style={{ width: 150 }}>목적</th>
                <th>수용 기준</th>
                {showUses && <th style={{ width: 200 }}>쓰는 규칙</th>}
                <th style={{ width: 104 }}>상태</th>
                <th style={{ width: 104 }}>설계</th>
              </tr>
            </thead>
            <tbody>
              {visible.map(({ f, i }) => {
                const design = ownDesigns.find((d) => d.basedOn.some((b) => b.feature === f.id))
                return [
                  <tr key={f.id} data-feature-id={f.id} className={`${f.status === '폐기' ? 'dim' : ''}${dropClass({ featureId: f.id })}`} {...dropProps({ featureId: f.id })}>
                    <td><input type="checkbox" aria-label={`${f.name} 실행 대상 선택`} checked={selected.includes(f.id)} onChange={(e) => setSelected(e.target.checked ? [...selected, f.id] : selected.filter((id) => id !== f.id))} /></td>
                    <td className="mono small"><div className="spec-row-id">
                      <button type="button" className="spec-drag-handle" aria-label={`${f.id} 순서 변경`} title="끌어서 기능 순서를 바꾸거나 Alt+↑/↓" {...handleProps({ featureId: f.id })}>⠿</button>
                      <span>{f.id}</span>
                    </div></td>
                    <td>
                      <div className="spec-feature-name">
                        <button type="button" className={`spec-feature-icon${f.icon ? '' : ' is-empty'}`} aria-label={`${f.name} 아이콘 설정`} title="이모지 아이콘 설정" onClick={() => setIconFor(f.id)}>{f.icon || '＋'}</button>
                        {/* 긴 이름도 다 보이게 줄바꿈해서 보여준다. 이름은 한 줄이므로 Enter·줄바꿈은 넣지 않는다 */}
                        <textarea
                          rows={1}
                          className="autogrow"
                          value={f.name}
                          onChange={(e) => update(i, { name: e.target.value.replace(/\n/g, ' ') })}
                          onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
                        />
                      </div>
                      <button
                        type="button"
                        className="link small spec-behaviors-toggle"
                        aria-expanded={opened.includes(f.id)}
                        aria-controls={`behaviors-${f.id}`}
                        onClick={() => setOpened((o) => (o.includes(f.id) ? o.filter((x) => x !== f.id) : [...o, f.id]))}
                      >
                        {opened.includes(f.id) ? '상세 동작 접기' : `상세 동작 ${f.acs.length}개 펼치기`}
                      </button>
                    </td>
                    <td>
                      <textarea rows={1} className="autogrow" value={f.purpose} onChange={(e) => update(i, { purpose: e.target.value })} />
                    </td>
                    <td>
                      {f.acs.map((a, k) => {
                        const st = a.num > 0 ? status?.acStatus[a.id] : undefined
                        return (
                          <div key={a.id} data-ac-id={a.id} className={`ac${dropClass({ featureId: f.id, acId: a.id })}`} {...dropProps({ featureId: f.id, acId: a.id })}>
                            <button type="button" className="spec-drag-handle" aria-label={`${f.id} AC${a.num || '+'} 순서 변경`} title="끌어서 수용 기준 순서를 바꾸거나 Alt+↑/↓" {...handleProps({ featureId: f.id, acId: a.id })}>⠿</button>
                            <span className="mono small">AC{a.num || '+'}</span>
                            <textarea
                              rows={1}
                              className="autogrow"
                              value={a.text}
                              onChange={(e) => update(i, { acs: f.acs.map((x, m) => (m === k ? { ...x, text: e.target.value } : x)) })}
                            />
                            {st && <Badge kind={st}>{AC_LABEL[st]}</Badge>}
                            <button className="icon" title="AC 삭제" onClick={() => update(i, { acs: f.acs.filter((_, m) => m !== k) })}>
                              ×
                            </button>
                          </div>
                        )
                      })}
                      <button className="small ghost" onClick={() => update(i, { acs: [...f.acs, { id: `draft-ac-${++nextDraftAc.current}`, num: 0, text: '' }] })}>
                        + AC
                      </button>
                    </td>
                    {showUses && (
                      <td>
                        <div className="uses">
                          {(f.uses ?? []).map((u) => (
                            <span key={u} className={`chip small ${ruleName(u) ? '' : 'bad'}`} title={ruleName(u) ?? '없는 규칙'}>
                              <span className="mono">{u}</span>
                              <span className="uses-name">{ruleName(u) ?? '없는 규칙'}</span>
                              <button className="icon" title="빼기" onClick={() => update(i, { uses: (f.uses ?? []).filter((x) => x !== u) })}>
                                ×
                              </button>
                            </span>
                          ))}
                          <button className="small ghost" onClick={() => setPicking(i)}>
                            + 규칙
                          </button>
                        </div>
                      </td>
                    )}
                    <td>
                      <select value={f.status} onChange={(e) => update(i, { status: e.target.value as FeatureStatus })}>
                        <option>초안</option>
                        <option>활성</option>
                        <option>폐기</option>
                      </select>
                    </td>
                    <td>
                      {design ? (
                        <span className="small">
                          있음 {design.stale.length > 0 && <Badge kind="fail">낡음</Badge>}
                        </span>
                      ) : (
                        <button
                          className="small ghost"
                          onClick={async () => {
                            await api.createDesign(spec.id, f.id).then(() => toast('설계를 만들었습니다. 설계 탭에서 편집하세요')).catch(errorToast)
                            onChanged()
                          }}
                        >
                          + 설계
                        </button>
                      )}
                    </td>
                  </tr>,
                  opened.includes(f.id) && (
                    <tr key={`${f.id}-behaviors`} className="spec-behaviors-row">
                      <td colSpan={showUses ? 8 : 7} id={`behaviors-${f.id}`}>
                        <BehaviorPanel
                          feature={f}
                          domains={domains ?? []}
                          domainId={domain.id}
                          documentPath={spec.file}
                          onChange={(acs) => update(i, { acs })}
                          onAdd={() => update(i, { acs: [...f.acs, { id: `draft-ac-${++nextDraftAc.current}`, num: 0, text: '' }] })}
                          onModelCreated={() => { reloadDomains(); onChanged() }}
                        />
                      </td>
                    </tr>
                  )
                ]
              })}
            </tbody>
          </table>
          {!visible.length && <Empty>{query.trim() ? '검색 결과가 없습니다' : `${noun}이 없습니다`}</Empty>}
          <div className="row between">
            <div className="row">
              <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={`새 ${noun} 이름`} onKeyDown={(e) => e.key === 'Enter' && add()} />
              <button onClick={add}>+ {noun}</button>
            </div>
            <button className="primary" disabled={!dirty} onClick={save}>
              표 저장
            </button>
          </div>
          <p className="muted small">
            {spec.role === 'rule'
              ? '규칙 명세: 이 도메인이 혼자 지키는 조건·상태 전이·계산·불변식. 사용자 기능은 루트 도메인의 기능 명세에 적고 여기 규칙을 참조합니다. '
              : showUses
                ? '기능 명세: 하위 도메인의 규칙을 조정해 이루는 사용자 기능. 쓰는 규칙이 크게 바뀌면 이 기능에 확인 항목이 생깁니다. '
                : ''}
            초안 행과 순서·아이콘은 기록 없이 고칠 수 있습니다. 활성 행의 내용을 고치면 변경 크기와 요약을 남겨야 하고, 큰 변경이면 그 기능의 설계와 테스트에 확인표시가 뜹니다.</p>
        </>
      )}
      {picking !== null && rows[picking] && (
        <RulePicker
          ruleSpecs={ruleSpecs}
          domains={domains ?? []}
          value={rows[picking].uses ?? []}
          onClose={() => setPicking(null)}
          onPick={(uses) => {
            update(picking, { uses })
            setPicking(null)
          }}
        />
      )}
      {iconFeature && <EmojiPicker key={iconFeature.id} title={`${iconFeature.name} 아이콘`} value={iconFeature.icon} onClose={() => setIconFor(null)} onPick={(icon) => setRows((all) => all.map((f) => f.id === iconFeature.id ? { ...f, icon } : f))} />}
    </div>
  )
}

/** 루트 기능이 쓰는 하위 도메인 규칙 고르기 (기능 전체 또는 AC 하나) */
function RulePicker({ ruleSpecs, domains, value, onClose, onPick }: { ruleSpecs: Spec[]; domains: Domain[]; value: string[]; onClose: () => void; onPick: (uses: string[]) => void }) {
  const [sel, setSel] = useState<string[]>(value)
  const toggle = (id: string) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]))
  return (
    <Modal title="쓰는 규칙 고르기" onClose={onClose} wide>
      <div className="muted small">이 기능을 이루려고 지켜야 하는 하위 도메인의 규칙입니다. 규칙 전체나 AC 하나를 고를 수 있습니다.</div>
      <div className="rule-picker">
        {ruleSpecs.map((s) => (
          <div key={s.id} className="uc-rules">
            <b className="small">{domains.find((d) => d.id === s.domainId)?.title}</b>
            {s.features.filter((f) => f.status !== '폐기').length === 0 && <div className="muted small">규칙이 없습니다</div>}
            {s.features
              .filter((f) => f.status !== '폐기')
              .map((f) => (
                <div key={f.id} className="uc-rule">
                  <label className="small">
                    <input type="checkbox" checked={sel.includes(f.id)} onChange={() => toggle(f.id)} />
                    <span className="mono muted">{f.id}</span> {f.name}
                  </label>
                  <div className="uc-rule-acs">
                    {f.acs.map((a) => (
                      <label key={a.id} className="small muted">
                        <input type="checkbox" checked={sel.includes(a.id)} disabled={sel.includes(f.id)} onChange={() => toggle(a.id)} />
                        AC{a.num}: {a.text}
                      </label>
                    ))}
                  </div>
                </div>
              ))}
          </div>
        ))}
      </div>
      <div className="row end">
        <button onClick={onClose}>취소</button>
        <button className="primary" onClick={() => onPick(sel)}>
          {sel.length}개 고르기
        </button>
      </div>
    </Modal>
  )
}

/**
 * 상세 동작: 수용 기준 하나를 언제, 누가, 무엇을 하면, 어떤 결과가 생기는지로 풀어 쓴다.
 * 수용 기준 문장은 표의 같은 칸과 이어져 있고, 동작에서 읽거나 바꾸는 모델을 고를 수 있다.
 */
function BehaviorPanel({ feature, domains, domainId, documentPath, onChange, onAdd, onModelCreated }: {
  feature: Feature
  domains: Domain[]
  domainId: string
  documentPath: string
  onChange: (acs: AC[]) => void
  onAdd: () => void
  onModelCreated: () => void
}) {
  const set = (k: number, patch: Partial<Behavior>) =>
    onChange(feature.acs.map((a, m) => {
      if (m !== k) return a
      const merged: Behavior = { ...a.behavior, ...patch }
      for (const key of Object.keys(merged) as (keyof Behavior)[]) if (!merged[key]) delete merged[key]
      const { behavior: _old, ...rest } = a
      return Object.keys(merged).length ? { ...rest, behavior: merged } : rest
    }))
  const setText = (k: number, text: string) => onChange(feature.acs.map((a, m) => (m === k ? { ...a, text } : a)))
  const fields: [keyof Behavior, string, string][] = [
    ['condition', '언제', '저장된 버전이 있을 때'],
    ['actor', '누가', '방 관리자'],
    ['action', '무엇을 하면', '목록에서 이전 버전을 선택해 복원한다'],
    ['result', '어떤 결과가 생기나요', '선택한 설정이 현재 방에 적용된다']
  ]
  return (
    <div className="behaviors" aria-label={`${feature.name} 상세 동작`}>
      <p className="small muted">
        각 동작은 언제, 누가, 무엇을 하면, 어떤 결과가 생기는지와 수용 기준으로 씁니다. 수용 기준은 한 동작에 하나씩 적어 검수 때 하나씩 확인합니다.
      </p>
      {feature.acs.length === 0 && <p className="small muted">아직 상세 동작이 없습니다. 아래 버튼으로 추가하세요.</p>}
      {feature.acs.map((a, k) => (
        <fieldset key={a.id} className="behavior" data-behavior-id={a.id}>
          <legend>
            상세 동작 {k + 1} <span className="mono small muted">AC{a.num || '+'}</span>
          </legend>
          <div className="behavior-grid">
            {fields.map(([key, label, example]) => (
              <label key={key} className="behavior-field">
                <span>{label}</span>
                <input value={a.behavior?.[key] ?? ''} placeholder={`예: ${example}`} onChange={(e) => set(k, { [key]: e.target.value })} />
              </label>
            ))}
            <div className="behavior-field wide">
              <LiveMarkdownEditor label="수용 기준" value={a.text} onChange={(v) => setText(k, v)} documentPath={documentPath} />
            </div>
            <div className="behavior-field wide">
              <span>이 동작에서 참조하는 모델</span>
              <ModelPicker
                domains={domains}
                label={`상세 동작 ${k + 1}에서 참조하는 모델`}
                value={a.behavior?.model}
                defaultDomainId={domainId}
                onChange={(model) => set(k, { model })}
                onCreated={onModelCreated}
              />
            </div>
          </div>
        </fieldset>
      ))}
      <button type="button" className="small ghost" onClick={onAdd}>+ 상세 동작</button>
      <p className="small muted">고친 내용은 아래 표 저장을 눌러야 명세에 남습니다.</p>
    </div>
  )
}
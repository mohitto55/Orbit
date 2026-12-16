import { useEffect, useState } from 'react'
import { api } from '../api'
import type { Design, DesignStep, Domain } from '../types'
import { Badge, Empty, askChange, errorToast, toast, useLoad } from '../ui'
import { History } from './Domains'
import { LiveMarkdownEditor } from '../LiveMarkdownEditor'
import { MarkdownHelp, ModelPicker } from '../Authoring'

type DesignWithStale = Design & { stale: { id: string; summary: string; target: string }[] }

export default function DesignPanel({ folder, system, refreshKey, onChanged }: { folder?: string; system?: boolean; refreshKey: number; onChanged: () => void }) {
  const [designs, reload] = useLoad(() => api.listDesigns() as Promise<DesignWithStale[]>, [refreshKey])
  const list = (designs ?? []).filter((d) => (system ? d.system : d.folder === folder))
  const [selected, setSelected] = useState<string | null>(null)
  const design = list.find((d) => d.id === selected) ?? list[0]

  if (!designs) return null
  if (system && list.length === 0) {
    return (
      <Empty>
        시스템 공통 설계가 없습니다.{' '}
        <button
          className="primary"
          onClick={async () => {
            await api.createSystemDesign().catch(errorToast)
            reload()
          }}
        >
          만들기
        </button>
      </Empty>
    )
  }
  if (list.length === 0) return <Empty>설계가 없습니다. 기능 명세 표의 행에서 "+ 설계"로 만드세요 (필요한 기능만).</Empty>

  return (
    <div className="split inner">
      {!system && (
        <div className="pane-list narrow">
          {list.map((d) => (
            <button key={d.id} className={`tree-item ${design?.id === d.id ? 'on' : ''}`} onClick={() => setSelected(d.id)}>
              {d.title} {d.stale.length > 0 && <Badge kind="fail">낡음</Badge>}
            </button>
          ))}
        </div>
      )}
      {design && <DesignEditor key={design.id + design.version} design={design} onSaved={() => { reload(); onChanged() }} />}    </div>
  )
}

function DesignEditor({ design, onSaved }: { design: DesignWithStale; onSaved: () => void }) {
  const [content, setContent] = useState(design.content)
  const [attaching, setAttaching] = useState(false)
  const [history, setHistory] = useState(false)
  useEffect(() => setContent(design.content), [design.content])
  const sections = [...design.content.matchAll(/\{#([a-z0-9-]+)\}/g)].map((m) => m[1])

  const save = async () => {
    if (attaching) return
    const change = await askChange(`${design.title} 저장`)
    if (!change) return
    let changed: string[] = []
    if (design.system && change.size === 'major' && sections.length) {
      const s = prompt(`바뀐 섹션 id (쉼표 구분, 비우면 전체): ${sections.join(', ')}`, '')
      if (s === null) return
      changed = s.split(',').map((x) => x.trim()).filter(Boolean)
    }
    try {
      const r = await api.saveDesign(design.id, content, change, changed)
      toast(r.review ? `저장했습니다. 확인표시 ${r.review.items.length}개가 생겼습니다` : `저장했습니다 (v${r.design.version})`)
      onSaved()
    } catch (e) {
      errorToast(e)
    }
  }

  return (
    <div className="editor grow">
      <div className="row between">
        <div className="muted small">
          {design.id} v{design.version}
          {design.basedOn.length > 0 && `, 기준: ${design.basedOn.map((b) => `${b.feature} (${b.ref} v${b.version})`).join(', ')}`}
          {design.refs.length > 0 && `, 참조: ${design.refs.map((r) => r.section).join(', ')}`}
        </div>
        <button className="small ghost" onClick={() => setHistory((h) => !h)}>
          {history ? '편집' : '변경 이력'}
        </button>
      </div>
      {design.stale.length > 0 && (
        <div className="banner warn">
          <div>
            <b>낡음</b>: 기준 기능 또는 참조한 공통 설계에 큰 변경이 있었습니다. 확인 필요 화면에서 처리하세요.
            <ul>
              {design.stale.map((c) => (
                <li key={c.id}>
                  {c.target}: {c.summary}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {history ? (
        <History target={design.id} />
      ) : (
        <>
          {!design.system && <StepsEditor design={design} onSaved={onSaved} />}
          <MarkdownHelp />
          <LiveMarkdownEditor label="설계 본문" value={content} onChange={setContent} documentPath={design.file} onAttachmentBusyChange={setAttaching} />
          <div className="row end">
            <button className="primary" disabled={content === design.content || attaching} onClick={save}>
              저장
            </button>
          </div>
        </>
      )}
    </div>
  )
}

const emptyStep = (): DesignStep => ({ action: '' })

/**
 * 실행 단계: 실제 실행 순서대로 단계를 적고, 각 단계에서 읽거나 바꾸는 모델과 담당 함수를 잇는다.
 * 모델이 없으면 그 자리에서 만들어 바로 잇는다. 본문과 따로 저장하며 설계 버전은 그대로다.
 */
export function StepsEditor({ design, onSaved }: { design: DesignWithStale; onSaved: () => void }) {
  const saved = design.steps ?? []
  const [steps, setSteps] = useState<DesignStep[]>(saved.length ? saved : [emptyStep()])
  const [domains, reloadDomains] = useLoad(() => api.listDomains() as Promise<Domain[]>, [])
  const savedKey = JSON.stringify(saved)
  useEffect(() => setSteps(saved.length ? saved : [emptyStep()]), [savedKey])
  const clean = steps.filter((s) => s.action.trim())
  const dirty = JSON.stringify(clean.map((s) => ({ ...s, action: s.action.trim() }))) !== savedKey
  const owner = (domains ?? []).find((d) => d.folder === design.folder)
  const set = (i: number, patch: Partial<DesignStep>) => setSteps((all) => all.map((s, j) => {
    if (j !== i) return s
    const next = { ...s, ...patch }
    for (const key of ['handler', 'model', 'operation'] as const) if (!next[key]) delete next[key]
    return next
  }))
  const save = async () => {
    try {
      await api.saveDesignSteps(design.id, clean)
      toast('실행 단계를 저장했습니다')
      onSaved()
    } catch (e) {
      errorToast(e)
    }
  }
  return (
    <section className="design-steps" aria-label="실행 단계">
      <div className="row between">
        <h4>실행 단계</h4>
        <span className="small muted">예: 1단계 <code>restore_version()</code>이 방 버전 스냅샷을 읽음, 2단계 방 설정에 적용해 변경</span>
      </div>
      <ol className="steps">
        {steps.map((s, i) => (
          <li key={i} className="step" data-step={i + 1}>
            <div className="step-grid">
              <label className="behavior-field wide">
                <span>{i + 1}단계에서 하는 일</span>
                <input value={s.action} placeholder="예: 선택한 스냅샷을 읽는다" onChange={(e) => set(i, { action: e.target.value })} />
              </label>
              <label className="behavior-field">
                <span>담당 함수 (선택 사항)</span>
                <input className="mono" value={s.handler ?? ''} placeholder="예: RoomConfigService.restore_version()" onChange={(e) => set(i, { handler: e.target.value })} />
              </label>
              <label className="behavior-field">
                <span>모델 사용 방식</span>
                <select value={s.operation ?? ''} onChange={(e) => set(i, { operation: e.target.value as DesignStep['operation'] })}>
                  <option value="">선택 사항</option>
                  <option>읽기</option>
                  <option>저장</option>
                  <option>변경</option>
                </select>
              </label>
              <div className="behavior-field wide">
                <span>이 단계의 모델</span>
                <ModelPicker
                  domains={domains ?? []}
                  label={`${i + 1}단계의 모델`}
                  value={s.model}
                  defaultDomainId={owner?.id}
                  onChange={(model) => set(i, { model })}
                  onCreated={reloadDomains}
                />
              </div>
            </div>
            {steps.length > 1 && (
              <button type="button" className="link small" onClick={() => setSteps((all) => all.filter((_, j) => j !== i))}>
                단계 삭제
              </button>
            )}
          </li>
        ))}
      </ol>
      <div className="row between">
        <button type="button" className="small ghost" onClick={() => setSteps((all) => [...all, emptyStep()])}>+ 구현 단계</button>
        <button className="primary small" disabled={!dirty} onClick={save}>단계 저장</button>
      </div>
    </section>
  )
}
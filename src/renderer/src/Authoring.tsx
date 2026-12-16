import { useState } from 'react'
import { api } from './api'
import type { PageProps } from './App'
import type { Domain } from './types'
import { CONCEPT_KINDS } from './types'
import { Modal, errorToast, toast } from './ui'
import { LiveMarkdownEditor } from './LiveMarkdownEditor'
import { Markdown } from './Markdown'
import type { ModelRefView } from '../../core/taskContext'

/**
 * 작성 화면 공통 부품.
 * 기능 명세의 상세 동작과 세부 구현의 실행 단계에서 모델을 고르고, 없으면 그 자리에서 만들어 바로 잇는다.
 * 모델 참조는 `도메인id/개념 이름` 문자열이다.
 */

export function domainPath(domains: Domain[], id: string): string[] {
  const byId = new Map(domains.map((d) => [d.id, d]))
  const names: string[] = []
  let cur = byId.get(id)
  while (cur && names.length < 20) {
    names.unshift(cur.title)
    cur = cur.parent ? byId.get(cur.parent) : undefined
  }
  return names
}

export interface ModelOption {
  ref: string
  domainId: string
  name: string
  kind: string
  path: string[]
}

export function modelOptions(domains: Domain[]): ModelOption[] {
  return domains
    .filter((d) => d.status !== '폐기됨')
    .flatMap((d) => d.model.map((c) => ({ ref: `${d.id}/${c.name}`, domainId: d.id, name: c.name, kind: c.kind, path: domainPath(domains, d.id) })))
    .sort((a, b) => a.path.join('/').localeCompare(b.path.join('/'), 'ko') || a.name.localeCompare(b.name, 'ko'))
}

export function findModel(domains: Domain[], ref: string | undefined): ModelOption | null {
  if (!ref) return null
  const at = ref.indexOf('/')
  if (at < 0) return null
  const domainId = ref.slice(0, at), name = ref.slice(at + 1)
  const domain = domains.find((d) => d.id === domainId)
  const concept = domain?.model.find((c) => c.name === name)
  return domain && concept ? { ref, domainId, name, kind: concept.kind, path: domainPath(domains, domainId) } : null
}

/** 모델의 소유 경로: 방 설정 › 방 버전과 적용 › 방 버전 스냅샷 */
export function ModelPath({ path, name }: { path: string[]; name?: string }) {
  const parts = name ? [...path, name] : path
  return (
    <span className="model-path">
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && <span className="sep" aria-hidden="true"> › </span>}
          {i === parts.length - 1 && name ? <b>{p}</b> : p}
        </span>
      ))}
    </span>
  )
}

export { modelUses, type ModelUse } from '../../core/taskContext'

/** Markdown 작성법: 작성 화면마다 같은 내용을 접어 둔다 */
export function MarkdownHelp() {
  return (
    <details className="md-help">
      <summary>Markdown 작성법</summary>
      <ul>
        <li><code>## 복원 범위</code><span>소제목</span></li>
        <li><code>**선택한 버전**만 적용</code><span>강조</span></li>
        <li><code>- [ ] 트리거 복원 확인</code><span>체크 항목</span></li>
        <li><code>`restore_version()` 호출 후 [[방 버전 스냅샷]] 확인</code><span>코드와 문서 연결</span></li>
      </ul>
      <p className="note">입력한 자리에서 바로 서식이 적용됩니다. 수용 기준처럼 표 안에 들어가는 칸은 한 줄 안에서 강조, 코드, 문서 연결을 쓸 수 있습니다.</p>
    </details>
  )
}

/** 모델 고르기. 찾는 모델이 없으면 '새 모델 작성'으로 만들고 이 칸에 바로 잇는다. */
export function ModelPicker({ domains, value, onChange, defaultDomainId, label, onCreated }: {
  domains: Domain[]
  value: string | undefined
  onChange: (ref: string) => void
  defaultDomainId?: string
  label: string
  onCreated?: () => void
}) {
  const [creating, setCreating] = useState(false)
  const options = modelOptions(domains)
  const missing = value && !options.some((o) => o.ref === value)
  return (
    <div className="model-picker">
      <select aria-label={label} value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
        <option value="">모델 선택 (선택 사항)</option>
        {missing && <option value={value}>{value} (없는 모델)</option>}
        {options.map((o) => (
          <option key={o.ref} value={o.ref}>{`${o.name}  (${o.path.join(' › ')})`}</option>
        ))}
      </select>
      <button type="button" className="link small" onClick={() => setCreating(true)}>새 모델 작성</button>
      {creating && (
        <NewModelModal
          domains={domains}
          defaultDomainId={defaultDomainId}
          onClose={() => setCreating(false)}
          onCreated={(ref) => {
            setCreating(false)
            onChange(ref)
            onCreated?.()
          }}
        />
      )}
    </div>
  )
}

/** 도메인, 모델 작성: 모델은 소유 도메인 한 곳에 속한다. 저장하면 그 도메인의 모델 표에 한 줄이 생긴다. */
export function NewModelModal({ domains, defaultDomainId, onClose, onCreated }: {
  domains: Domain[]
  defaultDomainId?: string
  onClose: () => void
  onCreated: (ref: string) => void
}) {
  const live = domains.filter((d) => d.status !== '폐기됨')
  const [domainId, setDomainId] = useState(defaultDomainId && live.some((d) => d.id === defaultDomainId) ? defaultDomainId : live[0]?.id ?? '')
  const [name, setName] = useState('')
  const [kind, setKind] = useState('Entity')
  const [behavior, setBehavior] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [attaching, setAttaching] = useState(false)
  const domain = domains.find((d) => d.id === domainId)
  const submit = async () => {
    if (busy || attaching || !domainId || !name.trim()) return
    setBusy(true)
    try {
      const r = await api.addConcept(domainId, { name, kind, behavior, code: code.split(',').map((c) => c.trim()).filter(Boolean) })
      toast(`${name.trim()} 모델을 만들고 작성하던 항목에 연결했습니다`)
      onCreated(r.ref)
    } catch (e) {
      errorToast(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title="새 모델 작성" onClose={onClose}>
      <p className="muted small">
        모델은 소유 도메인 한 곳에 속합니다. 여러 도메인이 관여해도 소유 경로는 하나만 고르고, 다른 도메인에서는 상세 동작이나 실행 단계에서 참조하세요.
      </p>
      {live.length === 0 ? (
        <p className="muted">도메인이 없습니다. 도메인 화면에서 먼저 도메인을 만드세요.</p>
      ) : (
        <>
          <div className="field">
            <label htmlFor="new-model-domain">소유 경로</label>
            <select id="new-model-domain" value={domainId} onChange={(e) => setDomainId(e.target.value)}>
              {live.map((d) => (
                <option key={d.id} value={d.id}>{domainPath(domains, d.id).join(' › ')}</option>
              ))}
            </select>
          </div>
          <div className="grid2">
            <div className="field">
              <label htmlFor="new-model-name">모델 이름</label>
              <input id="new-model-name" autoFocus value={name} placeholder="예: 방 버전 스냅샷" onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="new-model-kind">종류</label>
              <select id="new-model-kind" value={kind} onChange={(e) => setKind(e.target.value)}>
                {CONCEPT_KINDS.map((k) => <option key={k}>{k}</option>)}
              </select>
            </div>
          </div>
          <LiveMarkdownEditor label="책임 (상태와 행위)" value={behavior} onChange={setBehavior} documentPath={domain?.file ?? ''} onAttachmentBusyChange={setAttaching} />
          <p className="help small muted">이 모델이 지키는 것을 씁니다. 처리 순서는 세부 구현의 실행 단계에 적습니다.</p>
          <div className="field">
            <label htmlFor="new-model-code">담당 코드 (선택 사항, 쉼표로 구분)</label>
            <input id="new-model-code" value={code} placeholder="예: RoomVersionSnapshot" onChange={(e) => setCode(e.target.value)} />
          </div>
        </>
      )}
      <div className="row end">
        <button onClick={onClose}>취소</button>
        <button className="primary" disabled={busy || attaching || !domainId || !name.trim()} onClick={submit}>모델 저장</button>
      </div>
    </Modal>
  )
}

/**
 * 작성 안내: 할 일에 원하는 결과를 먼저 적고, 이미 있는 자료는 연결하고, 새로 결정한 내용만 문서에 추가한다.
 * 각 항목은 그 내용을 적는 페이지로 바로 간다.
 */
export function AuthorGuide({ defaultOpen, go }: { defaultOpen: boolean; go: PageProps['go'] }) {
  const routes: { title: string; text: string; action?: () => void }[] = [
    { title: '할 일', text: '모든 작업의 출발점입니다. 제목과 목표를 적고, 할 일을 열어 오른쪽 연결 문서에서 이미 있는 기능, 도메인, 모델을 찾아 연결합니다.' },
    { title: '기능 명세', text: '사용자가 보게 될 동작이 새로 생기거나 바뀔 때 씁니다. 기능 페이지의 수용 기준 탭에서 상세 동작마다 언제, 누가, 무엇을 하면, 결과를 쓰고 그 동작의 수용 기준을 한 줄에 하나씩 적습니다.', action: () => go('features') },
    { title: '모델', text: '새로 다뤄야 할 개념이 생겼을 때 씁니다. 모델은 소유 도메인 한 곳에 속하고, 상세 동작이나 구현 단계에서 모델을 고르다가 바로 만들 수도 있습니다. 문장 안의 [[모델 이름]]은 모델 페이지로 이어집니다.', action: () => go('domains') },
    { title: '현재 구현', text: '코드가 어떤 순서로 모델을 읽고 저장하는지 기능 페이지의 현재 구현 탭에 단계로 적습니다. 각 단계에 담당 함수와 모델을 잇습니다.', action: () => go('features') }
  ]
  return (
    <details className="author-guide" open={defaultOpen}>
      <summary>작성 안내</summary>
      <p className="muted">할 일에 원하는 결과를 먼저 적으세요. 이미 정해진 동작과 모델은 검색해서 연결하고, 새로 결정한 내용만 문서에 추가하세요.</p>
      <dl className="author-example">
        <dt>제목 예시</dt><dd>이전 방 버전 복원</dd>
        <dt>목표 예시</dt><dd>방 관리자가 저장된 버전을 선택해 현재 방에 다시 적용한다.</dd>
      </dl>
      <ul className="author-routes">
        {routes.map((r) => (
          <li key={r.title}>
            {r.action ? <button className="link" onClick={r.action}>{r.title}</button> : <strong>{r.title}</strong>}
            <p className="small muted">{r.text}</p>
          </li>
        ))}
      </ul>
    </details>
  )
}
/** 읽기 전용으로 보여줄 상세 동작 하나와 그 동작의 수용 기준 */
export interface BehaviorItem {
  name?: string
  condition?: string
  actor?: string
  action?: string
  result?: string
  model?: ModelRefView
  acs: { id: string; text: string }[]
}

/**
 * 시안의 기능 상세처럼 번호 붙은 상세 동작을 펼쳐 보여준다.
 * 동작 안에 동작 조건, 주체, 행동, 결과와 그 동작을 검수하는 수용 기준 목록이 함께 있다.
 */
export function BehaviorList({ items, loose = [], go, openAll = false, focusAc }: {
  items: BehaviorItem[]
  loose?: { id: string; text: string }[]
  go: PageProps['go']
  openAll?: boolean
  focusAc?: string
}) {
  const acNo = (id: string) => id.match(/-AC(\d+)$/)?.[1]
  const acList = (acs: { id: string; text: string }[]) => (
    <ul className="behavior-acs">
      {acs.map((a) => (
        <li key={a.id} className={a.id === focusAc ? 'focus' : undefined} data-ac-id={a.id}>
          <span className="behavior-ac-box" aria-hidden="true" />
          <Markdown source={a.text} className="behavior-ac-text" />
          {acNo(a.id) && <span className="mono small muted">AC{acNo(a.id)}</span>}
        </li>
      ))}
    </ul>
  )
  return (
    <div className="behavior-list">
      {items.length > 0 && (
        <ol>
          {items.map((b, i) => (
            <li key={i}>
              <details open={openAll || i === 0 || b.acs.some((a) => a.id === focusAc)}>
                <summary>
                  <span className="behavior-no">{i + 1}</span>
                  <span className="behavior-title">{b.name || b.action || `상세 동작 ${i + 1}`}</span>
                  <span className="small muted">수용 기준 {b.acs.length}개</span>
                </summary>
                <dl>
                  {b.condition && <><dt>동작 조건</dt><dd>{b.condition}</dd></>}
                  {b.actor && <><dt>주체</dt><dd>{b.actor}</dd></>}
                  {b.action && b.name && <><dt>행동</dt><dd>{b.action}</dd></>}
                  {b.result && <><dt>결과</dt><dd>{b.result}</dd></>}
                  {b.model && (
                    <>
                      <dt>참조 모델</dt>
                      <dd>
                        {b.model.domainId
                          ? <button className="link" title={[...b.model.path, b.model.name].join(' › ')} onClick={() => go('model', b.model!.ref)}>{b.model.name}</button>
                          : <span className="bad-text" title="모델 표에서 찾지 못했습니다">{b.model.ref} (없는 모델)</span>}
                      </dd>
                    </>
                  )}
                  <dt>수용 기준</dt>
                  <dd>{b.acs.length ? acList(b.acs) : <span className="muted">아직 없습니다</span>}</dd>
                </dl>
              </details>
            </li>
          ))}
        </ol>
      )}
      {loose.length > 0 && (
        <div className="behavior-loose">
          <p className="small muted">{items.length ? '상세 동작에 넣지 않은 수용 기준' : '수용 기준'}</p>
          {acList(loose)}
        </div>
      )}
    </div>
  )
}
import { useState } from 'react'
import { api } from './api'
import type { PageProps } from './App'
import type { Domain } from './types'
import { CONCEPT_KINDS } from './types'
import { Modal, errorToast, toast } from './ui'
import { LiveMarkdownEditor } from './LiveMarkdownEditor'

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
 * 각 항목은 그 작성 화면으로 바로 간다.
 */
export function AuthorGuide({ defaultOpen, go }: { defaultOpen: boolean; go: PageProps['go'] }) {
  const routes: { title: string; text: string; action: () => void }[] = [
    { title: '할 일 작성', text: '모든 작업의 출발점입니다. 제목과 목표만 있으면 저장되고, 명세나 모델은 나중에 연결해도 됩니다.', action: () => go('author', 'task') },
    { title: '기존 자료 연결', text: '할 일 제목을 눌러 상세를 열고 오른쪽 자료 연결에서 이미 있는 기능 명세, 도메인, 모델, 설계를 찾아 연결합니다.', action: () => go('author', 'link') },
    { title: '기능 명세 작성', text: '사용자가 보게 될 동작이 새로 생기거나 바뀔 때만 씁니다. 기능마다 상세 동작을 펼쳐 언제, 누가, 무엇을 하면, 결과, 수용 기준을 적습니다.', action: () => go('author', 'spec') },
    { title: '도메인, 모델 작성', text: '새로 다뤄야 할 개념이 생겼을 때만 씁니다. 모델은 소유 도메인 한 곳에 속하고, 상세 동작이나 실행 단계에서 바로 만들 수도 있습니다.', action: () => go('author', 'model') },
    { title: '세부 구현 작성', text: '코드가 어떤 순서로 모델을 읽고 저장하는지 실행 단계로 적습니다. 각 단계에 모델과 담당 함수를 잇습니다.', action: () => go('author', 'implementation') }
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
        {routes.map((r, i) => (
          <li key={r.title}>
            <button className="link" onClick={r.action}>{r.title}</button>
            <p className="small muted">{r.text}</p>
          </li>
        ))}
      </ul>
    </details>
  )
}
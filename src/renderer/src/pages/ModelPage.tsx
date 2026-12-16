import { useState } from 'react'
import { api } from '../api'
import type { PageProps } from '../App'
import { CONCEPT_KINDS } from '../types'
import { Empty, errorToast, toast, useLoad } from '../ui'
import { LiveMarkdownEditor } from '../LiveMarkdownEditor'
import { domainPath } from '../Authoring'
import { modelUses } from '../../../core/taskContext'

/**
 * 모델 페이지: 모델 하나를 `도메인id/개념 이름` 주소로 연다.
 * 소유 경로, 책임(상태와 행위), 불변 규칙, 담당 코드와, 이 모델을 쓰는 상세 동작과 구현 단계를 보여주고 그 자리에서 고친다.
 */
export default function ModelPage({ refreshKey, go, focus, reloadBadges }: PageProps) {
  const [domains, reloadDomains] = useLoad(() => api.listDomains(), [refreshKey])
  const [specs] = useLoad(() => api.listSpecs(), [refreshKey])
  const [designs] = useLoad(() => api.listDesigns(), [refreshKey])
  const ref = focus ?? ''
  const at = ref.indexOf('/')
  const domainId = ref.slice(0, at), name = ref.slice(at + 1)
  if (!domains || !specs || !designs) return null
  const domain = domains.find((d) => d.id === domainId)
  const concept = domain?.model.find((c) => c.name === name)
  if (!domain || !concept) return <div className="page"><button className="link small" onClick={() => go('domains')}>← 도메인</button><Empty>모델을 찾을 수 없습니다: {ref || '(주소 없음)'}</Empty></div>
  return <ModelBody key={`${ref}-${domain.version}`} domain={domain} conceptName={name} domains={domains} specs={specs} designs={designs} go={go} onSaved={(next) => { reloadDomains(); reloadBadges(); if (next !== ref) go('model', next) }} />
}

const fromCell = (s: string) => s.replace(/<br\s*\/?>/gi, '\n')

function ModelBody({ domain, conceptName, domains, specs, designs, go, onSaved }: {
  domain: Awaited<ReturnType<typeof api.listDomains>>[number]
  conceptName: string
  domains: Awaited<ReturnType<typeof api.listDomains>>
  specs: Awaited<ReturnType<typeof api.listSpecs>>
  designs: Awaited<ReturnType<typeof api.listDesigns>>
  go: PageProps['go']
  onSaved: (ref: string) => void
}) {
  const concept = domain.model.find((c) => c.name === conceptName)!
  const [name, setName] = useState(concept.name)
  const [kind, setKind] = useState(concept.kind)
  const [behavior, setBehavior] = useState(fromCell(concept.behavior))
  const [invariants, setInvariants] = useState(fromCell(concept.invariants))
  const [code, setCode] = useState(concept.code.join(', '))
  const [busy, setBusy] = useState(false)
  const ref = `${domain.id}/${concept.name}`
  const uses = modelUses(ref, specs, designs, domains)
  const dirty = name.trim() !== concept.name || kind !== concept.kind || behavior !== fromCell(concept.behavior) || invariants !== fromCell(concept.invariants) || code !== concept.code.join(', ')
  const save = async () => {
    if (!name.trim()) return toast('모델 이름을 입력해 주세요', 'error')
    setBusy(true)
    try {
      const r = await api.updateConcept(domain.id, concept.name, { name: name.trim(), kind, behavior, invariants, code: code.split(',').map((c) => c.trim()).filter(Boolean) })
      toast('모델을 저장했습니다')
      onSaved(r.ref)
    } catch (e) {
      errorToast(e)
    } finally {
      setBusy(false)
    }
  }
  const featureOfDesign = (designId: string) => designs.find((d) => d.id === designId)?.basedOn[0]?.feature
  return (
    <div className="page model-page" data-model={ref}>
      <nav className="crumbs small" aria-label="경로">
        <button className="link" onClick={() => go('domains')}>도메인</button>
        {domainPath(domains, domain.id).map((p, i) => {
          const id = ancestors(domains, domain.id)[i]
          return <span key={i}> › <button className="link" onClick={() => go('domains', id)}>{p}</button></span>
        })}
      </nav>
      <input className="feature-title" aria-label="모델 이름" value={name} onChange={(e) => setName(e.target.value)} />
      <div className="row model-meta">
        <select aria-label="모델 종류" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">종류 선택</option>
          {CONCEPT_KINDS.map((k) => <option key={k}>{k}</option>)}
        </select>
        <input className="mono model-code" aria-label="담당 코드" placeholder="담당 코드: 클래스나 파일 이름, 쉼표로 구분" value={code} onChange={(e) => setCode(e.target.value)} />
        {dirty && <span className="small feature-dirty">저장하지 않은 수정이 있습니다</span>}
        <button className="primary" disabled={!dirty || busy} onClick={save}>저장</button>
      </div>

      <section className="model-section">
        <h3>모델의 책임과 행위</h3>
        <p className="small muted">이 모델이 보관하는 상태와 하는 일을 씁니다. 행위마다 담당 함수를 <code>`함수()`</code>로 붙이면 찾기 쉽습니다.</p>
        <LiveMarkdownEditor label="모델의 책임과 행위" value={behavior} onChange={setBehavior} documentPath={domain.file} />
      </section>
      <section className="model-section">
        <h3>불변 규칙</h3>
        <LiveMarkdownEditor label="불변 규칙" value={invariants} onChange={setInvariants} documentPath={domain.file} />
      </section>
      <section className="model-section">
        <h3>이 모델을 쓰는 기능</h3>
        {uses.length === 0 ? <p className="small muted">아직 이 모델을 참조하는 상세 동작이나 구현 단계가 없습니다. 기능 페이지에서 상세 동작이나 구현 단계의 모델로 고르면 여기에 나옵니다.</p> : (
          <ul className="model-uses-list">
            {uses.map((u, i) => {
              const featureId = u.kind === 'behavior' ? u.ownerId : featureOfDesign(u.ownerId)
              const featureName = featureId ? specs.flatMap((s) => s.features).find((f) => f.id === featureId)?.name : undefined
              return (
                <li key={i}>
                  {featureId
                    ? <button className="link" onClick={() => go('features', `${featureId}#${u.kind === 'behavior' ? 'acs' : 'impl'}`)}>{featureName ?? u.ownerName} →</button>
                    : <span>{u.ownerName}</span>}
                  <span className="small muted">{featureId ? `${featureId}, ` : ''}{u.kind === 'behavior' ? '' : '현재 구현 '}{u.at}: {u.text}</span>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}

function ancestors(domains: { id: string; parent?: string }[], id: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (let cur = domains.find((d) => d.id === id); cur && !seen.has(cur.id); cur = cur.parent ? domains.find((d) => d.id === cur!.parent) : undefined) {
    seen.add(cur.id)
    out.unshift(cur.id)
  }
  return out
}

import { expect, it } from 'vitest'
import { finalResponse, resolveTaskLinks, taskGraphPort, taskLinkOptions } from '../src/core/taskContext'
import type { Domain } from '../src/core/domain'
import type { Spec } from '../src/core/spec'
import type { Design } from '../src/core/design'
import type { Pipeline, RunState } from '../src/core/pipeline'

const concept = (name: string) => ({ name, kind: 'Entity', behavior: `${name} 행위`, invariants: '', relations: [], code: [`${name}.ts`] })
const domain = (id: string, title: string, parent?: string, model: string[] = []): Domain => ({ id, title, folder: id, parent, subdomainType: 'Core', version: 1, status: 'active', links: [], content: '', role: `${title} 역할\n\n둘째 문단`, model: model.map(concept) })
const domains = [domain('room', '방 설정'), domain('version', '방 버전과 적용', 'room', ['방 버전 스냅샷', '이력']), domain('log', '감사 기록', undefined, ['이력'])]
const specs: Spec[] = [{ id: 'spec-room', domainId: 'room', folder: 'room', file: '', title: '', role: 'feature', version: 1, basedOn: [], acSeq: {}, content: '', features: [
  { id: 'RVER-F02', name: '이전 방 버전 복원', purpose: '되돌린다', status: '초안', acs: [{ id: 'RVER-F02-AC1', num: 1, text: '설정을 복원한다' }, { id: 'RVER-F02-AC2', num: 2, text: '트리거를 복원한다' }] }
] }]
const designs: Design[] = [{ id: 'design-restore', title: '복원 흐름', file: '', folder: 'version', system: false, version: 1, basedOn: [{ ref: 'spec-room', feature: 'RVER-F02', version: 1 }], refs: [], content: '# 복원 흐름\n\n스냅샷을 불러와\n적용한다.\n\n## 단계' }]

it('기능, 수용 기준, 도메인, 설계, 모델 링크를 경로와 함께 읽고 모르는 값은 그대로 알린다', () => {
  const docs = resolveTaskLinks(['RVER-F02-AC2', 'version', 'design-restore', '방 버전 스냅샷', 'log/이력', '이력', '없음', 'version'], domains, specs, designs)
  expect(docs.map((d) => d.kind)).toEqual(['feature', 'domain', 'design', 'model', 'model', 'missing', 'missing'])
  expect(docs[0]).toMatchObject({ featureId: 'RVER-F02', focusAc: 'RVER-F02-AC2', path: ['방 설정'], designs: [{ id: 'design-restore', title: '복원 흐름' }] })
  expect(docs[1]).toMatchObject({ path: ['방 설정', '방 버전과 적용'], models: ['방 버전 스냅샷', '이력'] })
  expect(docs[2]).toMatchObject({ domainId: 'version', summary: '스냅샷을 불러와 적용한다.' })
  expect(docs[3]).toMatchObject({ path: ['방 설정', '방 버전과 적용', '방 버전 스냅샷'], code: ['방 버전 스냅샷.ts'] })
  expect(docs[4]).toMatchObject({ domainId: 'log', name: '이력' })
  // 같은 이름의 모델이 둘이면 도메인을 붙여야 한다
  expect(docs[5]).toEqual({ kind: 'missing', link: '이력' })
})

it('자료 연결 후보는 겹치는 모델 이름에 도메인을 붙이고 폐기한 기능은 뺀다', () => {
  const options = taskLinkOptions(domains, [{ ...specs[0], features: [...specs[0].features, { id: 'RVER-F03', name: '폐기', purpose: '', status: '폐기', acs: [] }] }], designs)
  expect(options.filter((o) => o.kind === '모델').map((o) => o.id)).toEqual(['방 버전 스냅샷', 'version/이력', 'log/이력'])
  expect(options.some((o) => o.id === 'RVER-F03')).toBe(false)
  for (const o of options.filter((o) => o.kind === '모델')) expect(resolveTaskLinks([o.id], domains, specs, designs)[0].kind).toBe('model')
})

it('기능 명세는 기능 단위로 찾고, 설명, 상세 동작, 수용 기준, 쓰는 규칙 문장도 검색 글에 넣는다. 규칙은 따로 표시한다', () => {
  const rule: Spec = { ...specs[0], id: 'spec-version', domainId: 'version', folder: 'version', role: 'rule', features: [{ id: 'RVER-F01', name: '사본은 원본과 분리된다', purpose: '', status: '활성', acs: [{ id: 'RVER-F01-AC1', num: 1, text: '원본 수정이 사본을 바꾸지 않는다' }] }] }
  const feature = { ...specs[0].features[0], uses: ['RVER-F01'], behaviors: [{ name: '선택한 설정을 복원한다', action: '버전을 고른다' }] }
  const options = taskLinkOptions(domains, [rule, { ...specs[0], features: [feature] }], designs)
  const f = options.find((o) => o.id === 'RVER-F02')!
  expect(f).toMatchObject({ kind: '기능 명세', path: '방 설정' })
  expect(f.extra!.split('\n')).toEqual(['되돌린다', '선택한 설정을 복원한다, 버전을 고른다', 'AC1: 설정을 복원한다', 'AC2: 트리거를 복원한다', '사본은 원본과 분리된다'])
  expect(options.find((o) => o.id === 'RVER-F01')).toMatchObject({ kind: '규칙', path: '방 설정 › 방 버전과 적용' })
  // 기능이 규칙보다 먼저 나온다
  expect(options.findIndex((o) => o.id === 'RVER-F02')).toBeLessThan(options.findIndex((o) => o.id === 'RVER-F01'))
})

it('버튼에는 할 일 입력이 있는 작업 그래프만 연결하고 마지막 출력을 응답으로 고른다', () => {
  const g = (type: string, template = false) => ({ id: 'g', title: '검수', template, nodes: [{ id: 'in', kind: 'function-input', params: [{ id: 'job', name: '할 일', type }] }], edges: [] }) as unknown as Pipeline
  expect(taskGraphPort(g('task'))).toBe('job')
  expect(taskGraphPort(g('task[]'))).toBe('job')
  expect(() => taskGraphPort(g('spec'))).toThrow('할 일(Task) 입력이 없습니다')
  expect(() => taskGraphPort(g('task', true))).toThrow('함수는')
  expect(() => taskGraphPort(undefined)).toThrow('찾을 수 없습니다')
  const state = { nodes: { a: { status: 'done', name: '검토', output: '먼저', outputOrder: 1 }, b: { status: 'done', name: '결론', output: '  통과\n', outputOrder: 2 }, c: { status: 'done' } } } as unknown as RunState
  expect(finalResponse(state)).toEqual({ node: '결론', text: '통과', at: undefined })
  expect(finalResponse({ nodes: { a: { status: 'done', structuredOutput: { ok: true } } } } as unknown as RunState)?.text).toContain('"ok": true')
  expect(finalResponse({ nodes: {} } as unknown as RunState)).toBeUndefined()
})

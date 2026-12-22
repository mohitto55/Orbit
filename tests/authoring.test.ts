import { describe, expect, it } from 'vitest'
import { createDomain, listDomains, saveDomain } from '../src/core/domain'
import { addFeature, attachBehaviors, createSpec, getSpec, parseAcList, renderAcList, saveFeatures, storedBehaviors } from '../src/core/spec'
import { readMd } from '../src/core/md'
import { createDesign, listDesigns, saveDesignSteps } from '../src/core/design'
import { appendConcept, ensureModelSection, parseModel, replaceConcept } from '../src/core/model'
import { modelUses, parseSpecProposals, resolveTaskLinks } from '../src/core/taskContext'
import { newProject } from './helpers'

async function setup() {
  const ctx = await newProject()
  const room = await createDomain(ctx, { title: '방 설정', folder: 'room' })
  const version = await createDomain(ctx, { title: '방 버전과 적용', folder: 'room-version', parent: room.id })
  const content = appendConcept(version.content, { name: '방 버전 스냅샷', kind: 'Entity', behavior: '설정, 프롬프트, 트리거를 **함께** 보관한다\n바꾸지 않는다', code: ['RoomSnapshot'] })
  await saveDomain(ctx, version.id, { content }, { size: 'minor', summary: '모델 추가' })
  const spec = await createSpec(ctx, room.id)
  await addFeature(ctx, spec.id, { name: '이전 방 버전 복원' })
  return { ctx, room, version, spec }
}

describe('작성 흐름', () => {
  it('모델 표에 개념 한 줄을 넣고, 같은 이름은 막는다', async () => {
    const { ctx, version } = await setup()
    const d = (await listDomains(ctx)).find((x) => x.id === version.id)!
    expect(d.model).toEqual([expect.objectContaining({ name: '방 버전 스냅샷', kind: 'Entity', code: ['RoomSnapshot'] })])
    expect(d.model[0].behavior).toBe('설정, 프롬프트, 트리거를 **함께** 보관한다<br>바꾸지 않는다')
    expect(() => appendConcept(d.content, { name: '방 버전 스냅샷' })).toThrow(/이미 있는 모델/)
    const more = appendConcept(d.content, { name: '복원 이력', kind: 'Event', behavior: 'a | b' })
    expect(parseModel(more).map((c) => [c.name, c.behavior])).toEqual([['방 버전 스냅샷', '설정, 프롬프트, 트리거를 **함께** 보관한다<br>바꾸지 않는다'], ['복원 이력', 'a | b']])
  })

  it('모델 섹션만 있고 표가 없어도 표를 만들어 넣는다', () => {
    const content = ensureModelSection('# 도메인\n\n역할\n').replace(/\| 개념[\s\S]*$/, '')
    expect(parseModel(appendConcept(content, { name: '턴' })).map((c) => c.name)).toEqual(['턴'])
  })

  it('상세 동작 하나에 수용 기준 여러 개를 묶어 저장하고 다시 읽는다', async () => {
    const { ctx, spec, version } = await setup()
    const s = await getSpec(ctx, spec.id)
    const f = s.features[0]
    const ref = `${version.id}/방 버전 스냅샷`
    await saveFeatures(ctx, spec.id, [{ ...f, behaviors: [
      { condition: '저장된 버전이 있을 때', action: '선택한 버전을 복원한다', result: '현재 방에 적용된다', model: ref },
      { condition: '  ' },
      { action: '복원을 다시 시도한다' }
    ], acs: [
      { id: 'draft-1', num: 0, text: '설정이 **선택한 버전**과 일치한다', group: 0 },
      { id: 'draft-2', num: 0, text: '프롬프트와 트리거도 일치한다', group: 0 },
      { id: 'draft-3', num: 0, text: '재시도해도 버전이 늘지 않는다', group: 2 },
      { id: 'draft-4', num: 0, text: '아직 동작에 넣지 않은 기준' }
    ] }])
    const again = (await getSpec(ctx, spec.id)).features[0]
    expect(again.acs.map((a) => [a.id, a.group])).toEqual([['RO-F01-AC1', 0], ['RO-F01-AC2', 0], ['RO-F01-AC3', 1], ['RO-F01-AC4', undefined]])
    // 빈 칸만 있는 동작은 버리고 뒤 동작의 순번을 당긴다
    expect(again.behaviors).toEqual([
      { condition: '저장된 버전이 있을 때', action: '선택한 버전을 복원한다', result: '현재 방에 적용된다', model: ref },
      { action: '복원을 다시 시도한다' }
    ])
    const { data } = await readMd(spec.file)
    expect(data.behaviors[f.id][0].acs).toEqual(['RO-F01-AC1', 'RO-F01-AC2'])

    // 다른 행을 추가해 표를 다시 써도 상세 동작은 남는다
    await addFeature(ctx, spec.id, { name: '복원 취소' })
    expect((await getSpec(ctx, spec.id)).features[0].behaviors?.[0].model).toBe(ref)
  })

  it('예전 형식(수용 기준마다 동작 하나)도 동작 목록으로 읽는다', () => {
    const f = { id: 'RO-F01', name: '복원', purpose: '', status: '초안' as const, acs: [{ id: 'RO-F01-AC1', num: 1, text: 'a' }, { id: 'RO-F01-AC2', num: 2, text: 'b' }] }
    const read = attachBehaviors(f, { 'RO-F01-AC2': { action: '복원한다', actor: '' } })
    expect(read.behaviors).toEqual([{ action: '복원한다' }])
    expect(read.acs.map((a) => a.group)).toEqual([undefined, 0])
    expect(storedBehaviors(read)).toEqual([{ action: '복원한다', acs: ['RO-F01-AC2'] }])
    // 예전의 주체 칸은 없앴다. 적힌 값은 조건에 붙여 잃지 않는다
    const actors = attachBehaviors(f, { 'RO-F01': [{ condition: '저장된 버전이 있을 때', actor: '방 관리자', acs: ['RO-F01-AC1'] }, { actor: 'Orbit', action: '알린다', acs: [] }] })
    expect(actors.behaviors).toEqual([{ condition: '저장된 버전이 있을 때 (방 관리자)' }, { condition: 'Orbit', action: '알린다' }])
  })

  it('수용 기준 목록 Markdown을 한 줄에 하나씩 읽는다', () => {
    expect(parseAcList('- [ ] 설정이 **일치**한다\n- [x] 트리거도\n  이어지는 줄\n\n1. 번호 목록\n- ')).toEqual(['설정이 **일치**한다', '트리거도 이어지는 줄', '번호 목록'])
    expect(parseAcList('첫 기준\n\n둘째 기준')).toEqual(['첫 기준', '둘째 기준'])
    expect(parseAcList(renderAcList(['a', 'b']))).toEqual(['a', 'b'])
  })
  it('세부 구현의 실행 단계를 본문과 버전을 바꾸지 않고 저장한다', async () => {
    const { ctx, spec, version } = await setup()
    const design = await createDesign(ctx, spec.id, (await getSpec(ctx, spec.id)).features[0].id)
    const ref = `${version.id}/방 버전 스냅샷`
    const saved = await saveDesignSteps(ctx, design.id, [
      { action: '선택한 스냅샷을 읽는다', model: ref, operation: '읽기', handler: 'RoomConfigService.restore_version()' },
      { action: '   ' },
      { action: '복원 결과를 기록한다', operation: '잘못된 값' as any }
    ])
    expect(saved.version).toBe(design.version)
    expect(saved.content).toBe(design.content)
    const loaded = (await listDesigns(ctx)).find((d) => d.id === design.id)!
    expect(loaded.steps).toEqual([
      { action: '선택한 스냅샷을 읽는다', handler: 'RoomConfigService.restore_version()', model: ref, operation: '읽기' },
      { action: '복원 결과를 기록한다' }
    ])
  })

  it('모델에서 그 모델을 참조하는 상세 동작과 실행 단계로 돌아가고, 할 일 연결 문서에 보인다', async () => {
    const { ctx, spec, version, room } = await setup()
    const ref = `${version.id}/방 버전 스냅샷`
    const f = (await getSpec(ctx, spec.id)).features[0]
    await saveFeatures(ctx, spec.id, [{ ...f, behaviors: [{ action: '복원한다', model: ref }], acs: [{ id: 'd', num: 0, text: '일치한다', group: 0 }] }])
    const design = await createDesign(ctx, spec.id, f.id)
    await saveDesignSteps(ctx, design.id, [{ action: '스냅샷을 읽는다', model: ref, operation: '읽기' }])

    const domains = await listDomains(ctx)
    const specs = [await getSpec(ctx, spec.id)]
    const designs = await listDesigns(ctx)
    expect(modelUses(ref, specs, designs, domains)).toEqual([
      { kind: 'behavior', domainId: room.id, ownerId: f.id, ownerName: '이전 방 버전 복원', featureId: f.id, at: '상세 동작 1', text: '복원한다' },
      { kind: 'step', domainId: room.id, ownerId: design.id, ownerName: design.title, featureId: f.id, at: '1단계', text: '스냅샷을 읽는다' }
    ])

    const [feature, model, linkedDesign] = resolveTaskLinks([f.id, ref, design.id], domains, specs, designs)
    if (feature.kind !== 'feature' || model.kind !== 'model' || linkedDesign.kind !== 'design') throw new Error('종류가 다릅니다')
    expect(feature.behaviors).toEqual([{ action: '복원한다', model: { ref, domainId: version.id, name: '방 버전 스냅샷', path: ['방 설정', '방 버전과 적용'] }, acs: [{ id: `${f.id}-AC1`, text: '일치한다' }] }])
    expect(model.uses).toHaveLength(2)
    expect(linkedDesign.steps).toEqual([{ action: '스냅샷을 읽는다', operation: '읽기', model: { ref, domainId: version.id, name: '방 버전 스냅샷', path: ['방 설정', '방 버전과 적용'] } }])
  })

  it('모델 표의 한 줄을 고쳐도 관계 칸은 남고, 다른 모델과 이름이 겹치면 막는다', () => {
    let content = ensureModelSection('# 도메인\n')
    content = appendConcept(content, { name: '스냅샷', kind: 'Entity', behavior: '보관' })
    content = appendConcept(content, { name: '이력', kind: 'Event' })
    content = content.replace('| 이력 | Event |  |  |  |  |', '| 이력 | Event |  |  | 사용 [[스냅샷]] |  |')
    const next = replaceConcept(content, '이력', { name: '복원 이력', kind: 'Event', behavior: '누가 **언제**\n복원했는지', code: ['RestoreLog'] })
    const model = parseModel(next)
    expect(model.map((c) => c.name)).toEqual(['스냅샷', '복원 이력'])
    expect(model[1]).toEqual(expect.objectContaining({ behavior: '누가 **언제**<br>복원했는지', code: ['RestoreLog'], relations: [{ type: '사용', to: '스냅샷' }] }))
    expect(() => replaceConcept(next, '복원 이력', { name: '스냅샷' })).toThrow(/이미 있는 모델/)
    expect(() => replaceConcept(next, '없는 모델', { name: 'x' })).toThrow(/찾을 수 없습니다/)

    // 모델 페이지는 코드 칸을 보내지 않으므로 그대로 두고, 관계는 고친 대로 쓴다
    const again = parseModel(replaceConcept(next, '복원 이력', { name: '복원 이력', kind: 'Event', relations: [{ type: '기록 대상', to: '스냅샷' }, { type: '', to: '다른 도메인/설정' }] }))[1]
    expect(again.code).toEqual(['RestoreLog'])
    expect(again.relations).toEqual([{ type: '기록대상', to: '스냅샷' }, { type: '관련', to: '다른 도메인/설정' }])
  })

  it('실행 단계와 함께 구현 흐름 이름을 바꾼다', async () => {
    const { ctx, spec } = await setup()
    const design = await createDesign(ctx, spec.id, (await getSpec(ctx, spec.id)).features[0].id)
    const saved = await saveDesignSteps(ctx, design.id, [{ action: '읽는다' }], '복원 흐름')
    expect(saved.title).toBe('복원 흐름')
    expect(saved.version).toBe(design.version)
  })

  it('응답의 orbit-spec 블록을 기능별 명세 변경안으로 읽는다', () => {
    const text = [
      '검수 결과입니다.',
      '```orbit-spec RO-F01',
      'AC1: 설정이 **선택한 버전**과 일치한다',
      '이어지는 줄',
      'AC3: 트리거도 복원한다',
      '- 재시도해도 버전이 늘지 않는다',
      '```',
      '```orbit-spec RO-F02 (참고)',
      '```',
      '```js',
      'AC1: 코드',
      '```'
    ].join('\n')
    expect(parseSpecProposals(text)).toEqual([{ featureId: 'RO-F01', acs: [
      { num: 1, text: '설정이 **선택한 버전**과 일치한다\n이어지는 줄' },
      { num: 3, text: '트리거도 복원한다' },
      { num: 0, text: '재시도해도 버전이 늘지 않는다' }
    ] }])
  })
})
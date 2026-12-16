// 순수 함수만 둔다: 렌더러에서도 가져다 쓴다.
/** 수용 기준 목록 Markdown을 한 줄에 하나씩 읽는다. `- `, `- [ ] `, `1. ` 목록이나 그냥 줄 모두 받는다 */
export function parseAcList(markdown: string): string[] {
  const marker = /^([-*+]|\d+[.)])(?:\s+(?:\[[ xX]\]\s*)?(.*))?$/
  const lines = markdown.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const listed = lines.some((l) => marker.test(l))
  const items: string[] = []
  for (const line of lines) {
    const m = line.match(marker)
    if (m) { if (m[2]?.trim()) items.push(m[2].trim()) }
    else if (listed && items.length) items[items.length - 1] += ' ' + line
    else items.push(line)
  }
  return items
}

export function renderAcList(texts: string[]): string {
  return texts.map((t) => `- [ ] ${t}`).join('\n')
}
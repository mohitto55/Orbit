import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, on } from './api'
import { AGENT_LABELS, AGENT_PROVIDERS, defaultAccountId, freshQuotaWindows, type AccountView, type AgentProvider, type QuotaWindow } from '../../core/agentAccounts'
import { errorToast } from './ui'

const AccountsContext = createContext<{ rows: AccountView[]; loading: boolean; busy: boolean; error: string; refresh: (force?: boolean) => Promise<void> }>({ rows: [], loading: true, busy: false, error: '', refresh: async () => {} })
export const useAccounts = () => useContext(AccountsContext)

export function AccountsProvider({ children }: { children: ReactNode }) {
  const [rows, setRows] = useState<AccountView[]>([]), [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('')
  useEffect(() => {
    let alive = true, refreshing = false
    const failed = (e: unknown) => { if (alive) setError(e instanceof Error ? e.message : String(e)) }
    const load = () => { void api.listAgentAccounts().then((data) => { if (alive) { setRows(data ?? []); setError('') } }).catch(failed).finally(() => { if (alive) setLoading(false) }) }
    const update = async () => {
      if (document.visibilityState === 'hidden' || refreshing) return
      refreshing = true
      try { await api.refreshAgentAccounts(false) } catch (e) { failed(e) } finally { refreshing = false; if (alive) load() }
    }
    load(); void update()
    const off = on('accounts-changed', load), timer = setInterval(() => { load(); void update() }, 10_000)
    window.addEventListener('focus', update)
    return () => { alive = false; off(); clearInterval(timer); window.removeEventListener('focus', update) }
  }, [])
  const refresh = async (force = true) => {
    if (busy) return
    setBusy(true)
    try { setRows(await api.refreshAgentAccounts(force)); setError('') }
    catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }
  return <AccountsContext.Provider value={{ rows, loading, busy, error, refresh }}>{children}</AccountsContext.Provider>
}

export function remainingQuota(row?: AccountView): string {
  const windows = freshQuotaWindows(row?.observation)
  return windows.length ? windows.map((item) => `${item.label} 잔여 ${Math.max(0, 100 - item.usedPercent).toFixed(0)}%`).join(', ') : '사용량 미확인'
}

export type SelectAccount = (provider: AgentProvider, id: string) => Promise<void>

export function ProviderIcon({ provider }: { provider: AgentProvider }) {
  return provider === 'claude'
    ? <svg className="usage-provider-icon claude" viewBox="0 0 24 24" aria-hidden="true"><path fill="#D97757" d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z" /></svg>
    : <svg className="usage-provider-icon codex" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" fillRule="evenodd" d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" /></svg>
}

function shortReset(resetsAt?: string): string | undefined {
  if (!resetsAt) return undefined
  const left = Date.parse(resetsAt) - Date.now()
  if (!Number.isFinite(left) || left <= 0) return undefined
  const hours = Math.floor(left / 3_600_000), days = Math.floor(hours / 24)
  return days > 0 ? `${days}d ${hours % 24}h` : hours > 0 ? `${hours}h` : `${Math.max(1, Math.ceil(left / 60_000))}m`
}

export function longReset(resetsAt?: string): string | undefined {
  if (!resetsAt) return undefined
  const left = Date.parse(resetsAt) - Date.now()
  if (!Number.isFinite(left) || left <= 0) return undefined
  const hours = Math.floor(left / 3_600_000), days = Math.floor(hours / 24)
  if (days) return `${days}일 ${hours % 24}시간 후 초기화`
  if (hours) return `${hours}시간 후 초기화`
  return `${Math.max(1, Math.ceil(left / 60_000))}분 후 초기화`
}

export function unknownUsage(provider: AgentProvider, row: AccountView | undefined, loading: boolean): string {
  if (loading && !row?.observation) return '사용량 확인 중'
  if (row?.enabled === false) return '새 작업 사용 중지'
  if (row?.observation?.loggedIn === false) return '로그인 필요'
  if (row?.observation?.message) return row.observation.message
  if (row?.observation?.retryAt) return '사용량 다시 확인 대기'
  if (row?.observation?.windows.length) return '현재 사용량 미확인'
  return provider === 'claude' && row?.observation?.loggedIn === true ? 'Claude 실행 시 업데이트됨' : '사용량 미확인'
}

export function visibleQuotaWindows(row?: AccountView): QuotaWindow[] {
  if (row?.enabled === false || row?.observation?.loggedIn === false || row?.observation?.message) return []
  return freshQuotaWindows(row?.observation)
}

export function canonicalWindows(provider: AgentProvider, windows: QuotaWindow[]): QuotaWindow[] {
  const ids = provider === 'claude' ? ['five_hour', 'seven_day'] : ['codex:primary', 'codex:secondary', 'primary', 'secondary', 'week']
  return ids.map((id) => windows.find((window) => window.id === id)).filter((window): window is QuotaWindow => !!window)
}

function headlineWindow(provider: AgentProvider, windows: QuotaWindow[]): { window: QuotaWindow; scoped: boolean } | undefined {
  const candidates = canonicalWindows(provider, windows)
  if (candidates.length) return { window: candidates.reduce((current, next) => next.usedPercent > current.usedPercent ? next : current), scoped: false }
  return windows[0] ? { window: windows[0], scoped: true } : undefined
}

export function UsageBar({ usedPercent, label, health = false }: { usedPercent: number; label: string; health?: boolean }) {
  const used = Math.max(0, Math.min(100, usedPercent))
  return <span className={`usage-bar${health ? used >= 90 ? ' usage-urgent' : used >= 80 ? ' usage-warning' : ' usage-healthy' : ''}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used}>
    <span className="usage-bar-fill" style={{ width: `${used}%` }} />
  </span>
}

function ProviderUsage({ provider, row, loading }: { provider: AgentProvider; row?: AccountView; loading: boolean }) {
  const windows = visibleQuotaWindows(row)
  const headline = headlineWindow(provider, windows), primary = headline?.window, reset = shortReset(primary?.resetsAt)
  return <span className="usage-provider" title={`${AGENT_LABELS[provider]} ${row?.label ?? '기본 계정'}: ${primary ? `${primary.label} ${primary.usedPercent.toFixed(0)}% 사용` : '사용량 미확인'}`}>
    <ProviderIcon provider={provider} />
    {primary ? <>{headline?.scoped && <span className="usage-scope">{primary.label}</span>}{!headline?.scoped && <UsageBar usedPercent={primary.usedPercent} label={`${AGENT_LABELS[provider]} ${primary.label} 사용률`} />}<strong>{primary.usedPercent.toFixed(0)}%</strong>{!headline?.scoped && reset && <span className="usage-reset-short">{reset}</span>}</>
      : <span className="usage-unknown">{unknownUsage(provider, row, loading)}</span>}
  </span>
}

export function AccountStatus({ onManage, onSelect, changing }: { onManage: () => void; onSelect: SelectAccount; changing: boolean }) {
  const { rows, loading, busy, error, refresh } = useAccounts()
  const [hovered, setHovered] = useState(false), [focused, setFocused] = useState(false), [pinned, setPinned] = useState(false), [dismissed, setDismissed] = useState(false)
  const [expanded, setExpanded] = useState<AgentProvider>(), [detail, setDetail] = useState(true)
  const root = useRef<HTMLElement>(null)
  const open = !dismissed && (hovered || focused || pinned)
  useEffect(() => {
    if (!open) return
    const keydown = (event: KeyboardEvent) => { if (event.key === 'Escape') { setPinned(false); (root.current?.querySelector('.usage-trigger') as HTMLButtonElement | null)?.focus(); setDismissed(true) } }
    const outside = (event: PointerEvent) => { if (root.current && event.target instanceof Node && !root.current.contains(event.target)) { setPinned(false); setDismissed(true) } }
    document.addEventListener('keydown', keydown)
    document.addEventListener('pointerdown', outside)
    return () => { document.removeEventListener('keydown', keydown); document.removeEventListener('pointerdown', outside) }
  }, [open])
  const selected = (provider: AgentProvider) => rows.find((row) => row.provider === provider && row.selected)
  return <section ref={root} className="account-status" aria-label="실행 계정과 사용량"
    onMouseEnter={() => { setHovered(true); setDismissed(false) }} onMouseLeave={() => setHovered(false)}
    onFocusCapture={() => { setFocused(true); setDismissed(false) }} onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false) }}>
    <button type="button" className="usage-trigger" aria-label="계정 사용량 상세" aria-expanded={open} aria-controls="usage-detail" onClick={() => { setDismissed(false); setPinned((value) => !value) }}>
      <span className="usage-label">사용</span>
      {AGENT_PROVIDERS.map((provider) => <ProviderUsage key={provider} provider={provider} row={selected(provider)} loading={loading} />)}
    </button>
    <button type="button" className="usage-refresh" aria-label="모든 계정 사용량 새로고침" title="사용량 새로고침" disabled={busy} onClick={() => void refresh()}>↻</button>
    {open && <div className="usage-popover" id="usage-detail" role="region" aria-label="계정 사용량 상세">
      <div className="usage-popover-head"><strong>사용량</strong><span>모든 에이전트</span><button type="button" className="usage-popover-refresh" aria-label="사용량 새로고침" disabled={busy} onClick={() => void refresh()}>↻</button><span className="usage-popover-sort">사용량</span></div>
      <div className="usage-detail-mode" role="group" aria-label="사용량 표시 방식"><button type="button" aria-pressed={detail} onClick={() => setDetail(true)}>상세</button><button type="button" aria-pressed={!detail} onClick={() => setDetail(false)}>간략</button></div>
      {(['codex', 'claude'] as const).map((provider) => {
        const row = selected(provider), observation = row?.observation, windows = visibleQuotaWindows(row)
        const options = rows.filter((item) => item.provider === provider), headline = headlineWindow(provider, windows)?.window
        const visibleWindows = detail ? canonicalWindows(provider, windows) : headline ? [headline] : []
        const reset = longReset(headline?.resetsAt)
        return <div className="usage-detail-provider" key={provider}>
          <button type="button" className="usage-detail-summary" aria-label={`${AGENT_LABELS[provider]} 계정 상세`} aria-expanded={expanded === provider} onClick={() => setExpanded(expanded === provider ? undefined : provider)}>
            <span className="usage-icon-badge"><ProviderIcon provider={provider} /></span>
            <span className="usage-summary-copy"><span className="usage-summary-head"><strong>{AGENT_LABELS[provider]}</strong>{observation?.plan && <span className="usage-plan">{observation.plan}</span>}{reset && <span className="usage-summary-reset">{reset}</span>}{!headline && <span className="usage-summary-unknown">{unknownUsage(provider, row, loading)}</span>}</span>
              {!!visibleWindows.length && <span className="usage-summary-meters">{visibleWindows.map((window) => <span className="usage-summary-meter" key={window.id}><span title={window.label}>{window.label}</span><UsageBar usedPercent={window.usedPercent} label={`${AGENT_LABELS[provider]} ${window.label} 사용률`} /><strong>{window.usedPercent.toFixed(0)}%</strong></span>)}</span>}
            </span><span className="usage-chevron">›</span>
          </button>
          {expanded === provider && <div className="usage-expanded">
            <div className="usage-selected-account">현재 선택: {observation?.email ?? row?.label ?? '기본 계정'}</div>
            {observation?.message && <div className="usage-observation-message">{observation.message}</div>}
            {observation?.retryAt && <div className="usage-observation-message">{new Date(observation.retryAt).toLocaleString()} 다시 확인</div>}
            {windows.map((window) => <div className="usage-detail-window" key={window.id}><div className="usage-detail-window-head"><span>{window.label}</span><strong>{window.usedPercent.toFixed(0)}%</strong></div><UsageBar usedPercent={window.usedPercent} label={`${AGENT_LABELS[provider]} ${window.label} 사용률`} health /><small>{window.resetsAt ? `${new Date(window.resetsAt).toLocaleString()} 초기화` : '초기화 시각 미확인'}</small></div>)}
            <label className="usage-account-select">새 작업에 사용할 계정
              <select aria-label={`${AGENT_LABELS[provider]} 현재 계정`} value={row?.id ?? defaultAccountId(provider)} disabled={changing} onChange={(event) => { setPinned(false); setDismissed(true); void onSelect(provider, event.target.value).catch(errorToast) }}>
                {!options.length && <option value={defaultAccountId(provider)}>기본 계정</option>}
                {options.map((option) => <option key={option.id} value={option.id} disabled={!option.enabled}>{option.label}{option.selected ? ' (현재 선택)' : ''}</option>)}
              </select>
            </label>
          </div>}
        </div>
      })}
      {error && <p className="usage-detail-error" role="alert">{error}</p>}
      <button type="button" className="usage-manage" onClick={() => { setPinned(false); setDismissed(true); onManage() }}>계정 관리 및 사용량 세부 정보 <span>›</span></button>
    </div>}
  </section>
}

import { useState } from 'react'
import { canonicalWindows, longReset, ProviderIcon, unknownUsage, UsageBar, useAccounts, visibleQuotaWindows, type SelectAccount } from './AccountStatus'
import { api } from './api'
import { RunDrawer } from './Automation'
import { AGENT_LABELS, AGENT_PROVIDERS, accountBlock, type AccountView, type AgentAccountInput, type AgentProvider } from '../../core/agentAccounts'
import { Empty, errorToast, toast } from './ui'

function AccountEditor({ account, onClose }: { account?: AccountView; onClose: () => void }) {
  const [provider, setProvider] = useState<AgentProvider>(account?.provider ?? 'claude')
  const [label, setLabel] = useState(account?.label ?? ''), [configDir, setConfigDir] = useState(account?.configDir ?? '')
  const [enabled, setEnabled] = useState(account?.enabled ?? true), [blockUnknown, setBlockUnknown] = useState(account?.blockWhenUnknown ?? false)
  const [minimum, setMinimum] = useState(String(account?.minimumRemainingPercent ?? 0)), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const save = async () => {
    if (busy) return
    setBusy(true); setError('')
    try {
      const input: AgentAccountInput = { id: account?.id, provider, label, configDir, enabled, minimumRemainingPercent: Number(minimum), blockWhenUnknown: blockUnknown }
      await api.saveAgentAccount(input); toast('계정 설정을 저장했습니다'); onClose()
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
  }
  return <RunDrawer title={account ? '계정 설정' : '계정 등록'} onClose={() => { if (!busy) onClose() }}>
    <div className="field"><label htmlFor="account-provider">제공자</label><select id="account-provider" value={provider} disabled={!!account || busy} onChange={(e) => setProvider(e.target.value as AgentProvider)}>{AGENT_PROVIDERS.map((kind) => <option key={kind} value={kind}>{AGENT_LABELS[kind]}</option>)}</select></div>
    <div className="field"><label htmlFor="account-label">계정 이름</label><input id="account-label" value={label} disabled={busy} onChange={(e) => setLabel(e.target.value)} placeholder="예: 업무 계정" /></div>
    <div className="field"><label htmlFor="account-home">CLI 설정 폴더</label><input id="account-home" value={configDir} disabled={!!account || busy} onChange={(e) => setConfigDir(e.target.value)} placeholder="비워 두면 별도 로그인 폴더를 만듭니다" /><span className="small muted">이미 사용 중인 계정은 그 CLI 설정 폴더를 지정하세요. 새 계정은 등록 후 ‘로그인 / 터미널 열기’에서 로그인합니다.</span></div>
    <div className="field"><label htmlFor="account-minimum">이 잔여량 이하이면 새 실행 보류 (%)</label><input id="account-minimum" type="number" min={0} max={99} value={minimum} disabled={busy} onChange={(e) => setMinimum(e.target.value)} /><span className="small muted">0은 한도를 모두 썼을 때 보류합니다. 이미 실행 중인 작업은 계속 진행합니다.</span></div>
    <label className="run-terminal"><input type="checkbox" checked={blockUnknown} disabled={busy} onChange={(e) => setBlockUnknown(e.target.checked)} />최신 사용량이 미확인이면 실행 보류</label>
    <label className="run-terminal"><input type="checkbox" checked={enabled} disabled={busy} onChange={(e) => setEnabled(e.target.checked)} />이 계정으로 새 작업 시작 허용</label>
    {error && <p role="alert">{error}</p>}
    <footer className="row between"><button disabled={busy} onClick={onClose}>취소</button><button className="primary" disabled={busy || !label.trim()} onClick={() => void save()}>{busy ? '저장 중…' : '계정 저장'}</button></footer>
  </RunDrawer>
}

export function AgentAccounts({ onTerminal, onSelect, changing }: { onTerminal: (id: string) => void; onSelect: SelectAccount; changing: boolean }) {
  const { rows, error, loading } = useAccounts()
  const [editing, setEditing] = useState<AccountView | 'new'>(), [busy, setBusy] = useState<string>()
  const act = async (row: AccountView, action: 'refresh' | 'open' | 'remove') => {
    if (busy) return
    if (action === 'remove' && !await api.confirmAction(`“${row.label}” 계정 등록을 해제할까요? CLI 로그인과 세션 파일은 유지합니다.`)) return
    setBusy(row.id)
    try {
      if (action === 'refresh') await api.refreshAgentAccount(row.id)
      else if (action === 'open') onTerminal((await api.openAgentAccount(row.id)).id)
      else await api.removeAgentAccount(row.id)
    } catch (e) { errorToast(e) } finally { setBusy(undefined) }
  }
  return <section className="account-list" aria-label="계정과 사용량">
    <div className="account-page-head"><button className="primary" onClick={() => setEditing('new')}>계정 등록</button></div>
    {error && <p role="alert">{error}</p>}
    {loading ? <Empty>계정을 불러오는 중…</Empty> : <div className="account-provider-grid">{AGENT_PROVIDERS.map((provider) => <section className="account-provider-panel" key={provider} aria-label={`${AGENT_LABELS[provider]} 계정`}>
      <header className="account-provider-heading"><span className="usage-icon-badge"><ProviderIcon provider={provider} /></span><h3>{AGENT_LABELS[provider]}</h3><span className="account-usage-caption">사용률</span></header>
      {rows.filter((row) => row.provider === provider).map((row) => {
        const observation = row.observation, block = accountBlock(row, observation)
        const windows = visibleQuotaWindows(row), common = canonicalWindows(provider, windows)
        const commonIds = new Set(common.map((window) => window.id))
        const extra = windows.filter((window) => !commonIds.has(window.id))
        const login = observation?.loggedIn === false ? '로그인 필요' : observation?.loggedIn === true ? '로그인됨' : '로그인 상태 미확인'
        return <article className="account-row" key={row.id} aria-label={row.label}>
          <div className="account-row-title"><div className="account-row-name"><h4>{row.label}</h4>{row.selected && <span className="account-selected">현재 선택</span>}</div><span className="account-login-state">{login}</span></div>
          {observation?.email && <p className="account-identity"><span className="account-identity-email" title={observation.email}>{observation.email}</span>{observation.plan && <span className="usage-plan">{observation.plan}</span>}</p>}
          {!!common.length ? <div className="account-usage-list">{common.map((window) => <div className="account-usage-line" key={window.id}>
            <span className="account-window-label" title={window.label}>{window.label}</span>
            <UsageBar usedPercent={window.usedPercent} label={`${row.label} ${window.label} 사용률`} />
            <strong>{window.usedPercent.toFixed(0)}%</strong>
            <span className="account-window-reset">{longReset(window.resetsAt) ?? '초기화 시각 미확인'}</span>
          </div>)}</div> : row.enabled && observation?.loggedIn !== false && <p className="account-usage-empty">{windows.length ? '추가 사용량 구간은 아래에서 확인하세요' : unknownUsage(provider, row, loading)}</p>}
          {block && <p className="account-block" role="status">{block.message.replace(`${row.label}: `, '')}</p>}
          <div className="account-row-actions">
            {!row.selected && <button disabled={!!busy || changing || !row.enabled} onClick={() => void onSelect(row.provider, row.id).catch(errorToast)}>이 계정으로 전환</button>}
            <button disabled={!!busy} onClick={() => void act(row, 'refresh')}>{busy === row.id ? '처리 중…' : '새로고침'}</button>
            <button onClick={() => setEditing(row)}>계정 설정</button>
            <button disabled={!!busy} onClick={() => void act(row, 'open')}>로그인 / 터미널 열기</button>
          </div>
          <details className="account-more"><summary>추가 정보</summary>
            <dl>{observation?.message && (!row.enabled || observation.loggedIn === false) && <><dt>확인 오류</dt><dd>{observation.message}</dd></>}<dt>CLI 설정 폴더</dt><dd>{row.configDir}</dd><dt>계정 확인</dt><dd>{observation ? new Date(observation.checkedAt).toLocaleString() : '아직 조회하지 않음'}</dd><dt>사용량 확인</dt><dd>{observation?.quotaCheckedAt ? new Date(observation.quotaCheckedAt).toLocaleString() : '미확인'}</dd>{observation?.retryAt && <><dt>다시 확인</dt><dd>{new Date(observation.retryAt).toLocaleString()}</dd></>}</dl>
            {extra.map((window) => <div className="account-usage-line" key={window.id}><span className="account-window-label" title={window.label}>{window.label}</span><UsageBar usedPercent={window.usedPercent} label={`${row.label} ${window.label} 사용률`} /><strong>{window.usedPercent.toFixed(0)}%</strong><span className="account-window-reset">{longReset(window.resetsAt) ?? '초기화 시각 미확인'}</span></div>)}
            {!row.builtin && <button className="ghost danger" disabled={!!busy || row.selected} onClick={() => void act(row, 'remove')}>등록 해제</button>}
          </details>
        </article>
      })}
    </section>)}</div>}
    {editing && <AccountEditor account={editing === 'new' ? undefined : editing} onClose={() => setEditing(undefined)} />}
  </section>
}

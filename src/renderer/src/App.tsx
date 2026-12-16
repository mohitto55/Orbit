import { Fragment, memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, on, type Dashboard as DashboardData, type Project } from './api'
import type { AccountChangeRequest } from '../../main/api'
import { ChangeDialog, Modal, Toasts, UndoBar, errorToast, toast } from './ui'
import Start from './pages/Start'
import Dashboard from './pages/Dashboard'
import Domains from './pages/Domains'
import Reviews from './pages/Reviews'
import Tasks from './pages/Tasks'
import Features from './pages/Features'
import ModelPage from './pages/ModelPage'
import Verification from './pages/Verification'
import Drift from './pages/Drift'
import KnowledgePage from './pages/Knowledge'
import GraphPage from './pages/Graph'
import Settings from './pages/Settings'
import Terminals from './pages/Terminals'
import UpdateButton from './UpdatePanel'
import { Logo } from './Logo'
import Automation from './pages/Automation'
import { AutomationProvider } from './Automation'
import { AccountsProvider, AccountStatus, useAccounts } from './AccountStatus'
import { AgentAccounts } from './AgentAccounts'
import { accountBlock, defaultAccountId, type AccountView, type AgentProvider } from '../../core/agentAccounts'

export type Page = 'dashboard' | 'domains' | 'reviews' | 'tasks' | 'features' | 'model' | 'verification' | 'drift' | 'knowledge' | 'graph' | 'terminal' | 'automation' | 'accounts' | 'settings'

function pageLabel(p: Page): string {
  if (p === 'model') return '모델'
  if (p === 'accounts') return '계정'
  return NAV.find((n) => n.id === p)?.label ?? '이전 화면'
}

const NAV: { id: Page; label: string; group?: string; badge?: (d: DashboardData) => number }[] = [
  { id: 'dashboard', label: '대시보드', group: '작업' },
  { id: 'tasks', label: '할 일', badge: (d) => d.inbox + d.dueTasks.length },
  { id: 'features', label: '기능 목록' },
  { id: 'domains', label: '도메인' },
  { id: 'reviews', label: '변경 검토', badge: (d) => d.pendingReviews + d.pendingRequests },
  { id: 'verification', label: '테스트', group: '확인', badge: (d) => d.lastRun?.failed ?? 0 },
  { id: 'drift', label: '도메인 점검', badge: (d) => (d.driftDue ? d.pendingSessions : 0) },
  { id: 'knowledge', label: '지식', group: '자료' },
  { id: 'graph', label: '관계도' },
  { id: 'automation', label: '자동화', group: '도구' },
  { id: 'terminal', label: '터미널' },
  { id: 'settings', label: '설정' }
]

export interface PageProps {
  refreshKey: number
  /** 화면 이동. replace면 뒤로가기 기록을 남기지 않는다 (같은 화면 안의 탭 전환) */
  go: (page: Page, focus?: string, opts?: { replace?: boolean }) => void
  focus?: string
  reloadBadges: () => void
}

export default function App() {
  return <AccountsProvider><Application /></AccountsProvider>
}

function Application() {
  const { rows: accounts, loading: accountsLoading } = useAccounts()
  const [project, setProject] = useState<Project | null>(null)
  const [page, setPage] = useState<Page>(() => {
    const saved = localStorage.getItem('orbit:last-page')
    return saved === 'accounts' ? 'accounts' : NAV.find((item) => item.id === saved)?.id ?? 'dashboard'
  })
  const [focus, setFocus] = useState<string | undefined>()
  const [refreshKey, setRefreshKey] = useState(0)
  const [badges, setBadges] = useState<DashboardData | null>(null)
  const [capture, setCapture] = useState(false)
  const [accountChange, setAccountChange] = useState<{ request: Omit<AccountChangeRequest, 'mode'>; sourceTitle: string; sourceAccount: string; target: AccountView } | null>(null)
  const [changingAccount, setChangingAccount] = useState(false), [accountChangeError, setAccountChangeError] = useState('')
  const accountChangeBusy = useRef(false)

  const reloadBadges = useCallback(() => {
    if (project) api.dashboard().then(setBadges).catch(() => {})
  }, [project])

  useEffect(() => {
    api.currentProject().then(setProject).catch(errorToast)
  }, [])

  useEffect(() => { setAccountChange(null) }, [project?.projectDir])

  useEffect(() => {
    reloadBadges()
  }, [reloadBadges, refreshKey, page])

  useEffect(() => {
    const offFiles = on('files-changed', () => setRefreshKey((k) => k + 1))
    const offError = on('project-error', (message: string) => errorToast(new Error(message)))
    const offTests = on('test-done', () => setRefreshKey((k) => k + 1))
    const offCapture = on('quick-capture', () => setCapture(true))
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'KeyN') {
        e.preventDefault(); e.stopPropagation()
        if (!e.repeat) void api.newWindow().catch(errorToast)
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'Space') setCapture(true)
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      offFiles()
      offError()
      offTests()
      offCapture()
      window.removeEventListener('keydown', onKey, true)
    }
  }, [])

  // 뒤로가기: 지나온 화면과 그 화면의 위치(focus)를 쌓아 두고, 버튼, Alt+왼쪽 화살표, 마우스 뒤로 버튼으로 돌아간다
  const here = useRef<{ page: Page; focus?: string }>({ page, focus })
  here.current = { page, focus }
  const trail = useRef<{ page: Page; focus?: string }[]>([])
  const [backTo, setBackTo] = useState<{ page: Page; focus?: string } | null>(null)
  const back = () => {
    const prev = trail.current.pop()
    setBackTo(trail.current.at(-1) ?? null)
    if (!prev) return
    setPage(prev.page)
    localStorage.setItem('orbit:last-page', prev.page)
    setFocus(prev.focus)
  }
  const backRef = useRef(back)
  backRef.current = back
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.key !== 'ArrowLeft' || e.ctrlKey || e.shiftKey || e.metaKey) return
      if ((e.target as HTMLElement | null)?.closest?.('.xterm, input, textarea, [contenteditable="true"]')) return
      e.preventDefault()
      backRef.current()
    }
    const onMouse = (e: MouseEvent) => { if (e.button === 3) { e.preventDefault(); backRef.current() } }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mouseup', onMouse)
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('mouseup', onMouse) }
  }, [])

  const go = (p: Page, f?: string, opts?: { replace?: boolean }) => {
    const cur = here.current
    if (!opts?.replace && (cur.page !== p || cur.focus !== f)) {
      trail.current.push(cur)
      if (trail.current.length > 50) trail.current.shift()
      setBackTo(cur)
    }
    setPage(p)
    localStorage.setItem('orbit:last-page', p)
    setFocus(f)
  }

  const selectAccount = async (provider: AgentProvider, targetId: string) => {
    if (accountChangeBusy.current || accountChange) return
    accountChangeBusy.current = true; setChangingAccount(true)
    try {
      const [rows, source] = await Promise.all([api.listAgentAccounts(), api.termPeekAccountSource(provider, targetId)])
      const target = rows.find((row) => row.provider === provider && row.id === targetId)
      if (!target || !target.enabled) throw new Error('사용 가능한 계정을 선택하세요')
      const expectedSelectedId = rows.find((row) => row.provider === provider && row.selected)?.id ?? defaultAccountId(provider)
      const request = { provider, targetId, expectedSelectedId, ...(source ? { source: { id: source.id, accountId: source.accountId, pid: source.pid, launchSequence: source.launchSequence } } : {}) }
      if (source) {
        setAccountChange({ request, sourceTitle: source.title, sourceAccount: rows.find((row) => row.id === source.accountId)?.label ?? source.accountId, target })
        setAccountChangeError('')
      } else await api.changeAgentAccount({ ...request, mode: 'keep' })
    } finally { accountChangeBusy.current = false; setChangingAccount(false) }
  }

  const applyAccountChange = async (mode: AccountChangeRequest['mode']) => {
    if (!accountChange || accountChangeBusy.current) return
    accountChangeBusy.current = true; setChangingAccount(true); setAccountChangeError('')
    try {
      const created = await api.changeAgentAccount({ ...accountChange.request, mode })
      setAccountChange(null)
      if (created) go('terminal', created.id)
    } catch (error) { setAccountChangeError(error instanceof Error ? error.message : String(error)) }
    finally { accountChangeBusy.current = false; setChangingAccount(false) }
  }

  if (!project) {
    return (
      <>
        <Start onOpen={setProject} />
        <div className="start-version">
          <UpdateButton />
        </div>
        <Toasts />
        <UndoBar />
      </>
    )
  }

  const props: PageProps = { refreshKey, go, reloadBadges: () => setRefreshKey((k) => k + 1) }

  return (
    <div className="app">
      <div className="app-body">
      <aside className="side">
        <div className="brand">
          <span className="brand-name">
            <Logo size={22} /> {project.settings.name || 'Orbit'}
          </span>
          <small title={project.projectDir}>{project.projectDir.split(/[\\/]/).pop()}</small>
        </div>
        <nav>
          {NAV.map((n) => {
            const count = badges && n.badge ? n.badge(badges) : 0
            return (
              <Fragment key={n.id}>
                {n.group && <div className="nav-group">{n.group}</div>}
                <button className={page === n.id || (page === 'model' && n.id === 'domains') ? 'on' : ''} onClick={() => go(n.id, n.id === 'automation' ? 'runs' : undefined)}>
                  {n.label}
                  {count > 0 && <span className="count">{count}</span>}
                </button>
              </Fragment>
            )
          })}
        </nav>
        <div className="side-foot">
          <UpdateButton />
          <button className="ghost" onClick={() => setCapture(true)} title="Ctrl+Shift+Space">
            + 할 일 추가
          </button>
          <div className="row"><button className="ghost" onClick={() => void api.newWindow().catch(errorToast)} title="Ctrl+Shift+N">새 창</button><button
            className="ghost"
            onClick={async () => {
              await api.closeProject()
              setFocus(undefined)
              setProject(null)
            }}
          >
            프로젝트 닫기
          </button></div>
        </div>
      </aside>
      <main className="main" key={project.projectDir}>
        <div className="main-bar">
          <button className="ghost small main-back" disabled={!backTo} onClick={back} title="뒤로 (Alt+왼쪽 화살표)" aria-label="뒤로">
            ← {backTo ? pageLabel(backTo.page) : '뒤로'}
          </button>
        </div>
        <div className="main-pages">
        <AutomationProvider go={go}>
        <PageView visible={page === 'dashboard'}><Dashboard {...props} /></PageView>
        <PageView visible={page === 'domains'}><Domains {...props} focus={page === 'domains' ? focus : undefined} /></PageView>
        <PageView visible={page === 'reviews'}><Reviews {...props} focus={page === 'reviews' ? focus : undefined} /></PageView>
        <PageView visible={page === 'tasks'}><Tasks {...props} focus={page === 'tasks' ? focus : undefined} /></PageView>
        <PageView visible={page === 'features'}><Features {...props} focus={page === 'features' ? focus : undefined} /></PageView>
        <PageView visible={page === 'model'}><ModelPage {...props} focus={page === 'model' ? focus : undefined} /></PageView>
        <PageView visible={page === 'verification'}><Verification {...props} /></PageView>
        <PageView visible={page === 'drift'}><Drift {...props} /></PageView>
        <PageView visible={page === 'knowledge'}><KnowledgePage {...props} /></PageView>
        <PageView visible={page === 'graph'}><GraphPage {...props} /></PageView>
        <PageView visible={page === 'settings'}><Settings {...props} onSaved={() => api.currentProject().then(setProject)} /></PageView>
        <PageView visible={page === 'accounts'}><div className="page"><h2>계정·사용량</h2><AgentAccounts onTerminal={(id) => go('terminal', id)} onSelect={selectAccount} changing={changingAccount || !!accountChange} /></div></PageView>
        <PageView visible={page === 'automation'}><Automation {...props} focus={page === 'automation' ? focus : undefined} /></PageView>
        <Terminals visible={page === 'terminal'} focus={page === 'terminal' ? focus : undefined} onGraphs={() => go('automation', 'graphs')} />
        </AutomationProvider>
        </div>
      </main>
      </div>
      <footer className="app-status-bar">
        <AccountStatus onManage={() => go('accounts')} onSelect={selectAccount} changing={changingAccount || !!accountChange} />
      </footer>
      {capture && <QuickCapture onClose={() => setCapture(false)} onSaved={() => setRefreshKey((k) => k + 1)} />}
      {accountChange && (() => {
        const target = accountsLoading ? accountChange.target : accounts.find((row) => row.provider === accountChange.request.provider && row.id === accountChange.request.targetId)
        const blocked = target ? accountBlock(target, target.observation) : undefined
        return <Modal title="계정 변경" onClose={() => { if (!changingAccount) setAccountChange(null) }}>
          <p>현재 “{accountChange.sourceTitle}” 대화는 {accountChange.sourceAccount} 계정으로 계속 실행됩니다. {target?.label ?? accountChange.target.label} 계정을 새 작업의 기본 계정으로 선택합니다.</p>
          <p className="small muted">기존 대화와 탭은 두 선택 모두에서 유지됩니다. 새 세션은 선택한 계정으로 새 대화를 시작하며 대화 기록이나 로그인 정보를 옮기지 않습니다.</p>
          {!target && <p role="alert">선택한 계정이 등록 해제되었습니다. 취소하고 다시 선택하세요.</p>}
          {target && !target.enabled && <p role="alert">선택한 계정이 사용 중지되었습니다. 취소하고 다시 선택하세요.</p>}
          {target?.enabled && blocked && <p role="alert">새 세션 시작 보류: {blocked.message}{blocked.retryAt ? ` (다시 시도: ${new Date(blocked.retryAt).toLocaleString()})` : ''}. 기존 세션 유지는 선택할 수 있습니다.</p>}
          {accountChangeError && <p role="alert">{accountChangeError}</p>}
          <div className="row end"><button disabled={changingAccount} onClick={() => setAccountChange(null)}>취소</button><button disabled={changingAccount || !target?.enabled} onClick={() => void applyAccountChange('keep')}>기존 세션 유지</button><button className="primary" disabled={changingAccount || !target?.enabled || !!blocked} onClick={() => void applyAccountChange('fresh')}>{changingAccount ? '적용 중…' : '새 계정으로 새 세션 시작'}</button></div>
        </Modal>
      })()}
      <ChangeDialog />
      <Toasts />
      <UndoBar />
    </div>
  )
}

/** PL-F01-AC3: 처음 연 화면만 유지한다. 숨긴 화면의 데이터 갱신은 다시 볼 때 반영한다. */
const PageView = memo(function PageView({ visible, children }: { visible: boolean; children: ReactNode }) {
  const [opened, setOpened] = useState(visible)
  useEffect(() => { if (visible) setOpened(true) }, [visible])
  return visible || opened ? <div className="page-view" hidden={!visible}>{children}</div> : null
}, (previous, next) => !previous.visible && !next.visible)

/** TK-F01: 한 줄 입력 → Inbox 저장. 분류 입력 없음. */
function QuickCapture({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [text, setText] = useState('')
  const save = async () => {
    if (!text.trim()) return
    try {
      await api.addInbox(text)
      toast('Inbox에 저장했습니다')
      onSaved()
      onClose()
    } catch (e) {
      errorToast(e)
    }
  }
  return (
    <Modal title="할 일 추가" onClose={onClose}>
      <input
        autoFocus
        value={text}
        placeholder="나중에 할 일 한 줄 (Enter로 저장, 분류는 나중에)"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void save()
          if (e.key === 'Escape') onClose()
        }}
      />
    </Modal>
  )
}

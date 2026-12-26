'use client'

import { useState, useEffect, useRef } from 'react'
import { useEmbed } from '@/lib/embed'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ZoneBanner } from '@/components/controls/ZoneBanner'
import { UpdatePrompt } from '@/components/updater/UpdatePrompt'
import { LocalLinkPanel } from '@/components/controls/LocalLinkPanel'
import { AutoConnectAgent } from '@/components/settings/autoconnect/AutoConnectAgent'
import { IS_EDGE } from '@/lib/edge'
import { isLocalServer } from '@/lib/server-url'
import { useDrone, disconnectTelemetryLink } from '@/hooks/useDrone'
import { WebRTCProvider } from '@/contexts/WebRTCContext'
import { useWebRTCContext } from '@/contexts/WebRTCContext'
import { useDroneStore } from '@/store/drone'
import { getSocket } from '@/lib/socket'
import { cn } from '@/lib/utils'
import Image from 'next/image'
import { Navigation, Map, Sparkles, Wrench, Settings, AlertTriangle, Building2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useSwarmStore } from '@/store/swarm'
import { FleetAside } from '@/components/swarm/FleetAside'
import { StatusBar } from '@/components/layout/StatusBar'
import { FlightAlerts } from '@/components/layout/FlightAlerts'
import { getStatusBarEnabled, STATUSBAR_CHANGE_EVENT } from '@/lib/statusBarSettings'
import { useAuthGate, hasConsoleAccess } from '@/hooks/useAuthGate'
import { useClientValueOn, useHydrated } from '@/hooks/useClientValue'
import { AccountMenu } from '@/components/layout/AccountMenu'
import { CommandRefusalBanner } from '@/components/controls/CommandRefusalBanner'
import { TakeoverBanner } from '@/components/controls/TakeoverBanner'
import { RuleToasts } from '@/components/notifications/RuleToasts'
import { useAccess } from '@/hooks/useAccess'
import { onWorkspaceSwitch } from '@/lib/workspaceSwitch'

// Redesign 2026-12 (docs/REDESIGN_PROPOSAL.md): the spaces a pilot works in,
// then staff tools, then the foot (console, settings, account). One
// interface for everyone; there is no Normal / Dev split any more.
const NAV = [
    { href: '/fly',       label: 'Fly',     icon: Navigation },
    { href: '/mission',   label: 'Plan',    icon: Map },
    { href: '/modules',   label: 'AI',      icon: Sparkles },
    { href: '/telemetry', label: 'Vehicle', icon: Wrench },
]
// Staff-only rail items. None for now:
// - Fleet moved into Fly (2026-12-13): the swarm switch and fleet list sit in
//   Fly's Setup tab and the map shows the fleet.
// - Deliveries is hidden (owner, 2026-12-13): it becomes a custom build for
//   specific customers and returns after the redesign. Its route stays.
const NAV_STAFF: { href: string; label: string; icon: typeof Navigation }[] = []

// Pages a customer-only account never opens (docs/ACCESS_MODEL.md section
// 8a): HYRAK's deliveries. The Mission tab is every customer's since phase
// 2b (their own workspace's plans and permits, section 8b).
const STAFF_ONLY_PATHS = ['/deliveries']
const isStaffOnlyPath = (path: string) => STAFF_ONLY_PATHS.some(p => path === p || path.startsWith(p + '/'))

// Mount socket ONCE at layout level - persists across all tab navigation
function DroneConnection() {
    useDrone()
    const { isCustomer } = useAccess()
    // Persisted swarm flag, read after mount (see store/swarm.ts hydrate).
    // Swarm and the fleet are staff-only: a customer never turns it on, even
    // when this tab last held a staff session.
    useEffect(() => { if (!isCustomer) useSwarmStore.getState().hydrate() }, [isCustomer])
    return null
}

// A customer's session belongs to one workspace, so switching ends it
// (lib/workspaceSwitch): stop the stream and release the drone link first,
// so nothing keeps feeding the old session while the socket reconnects.
function WorkspaceSwitchTeardown() {
    const { stopStream } = useWebRTCContext()
    const live = useRef({ stopStream })
    useEffect(() => { live.current = { stopStream } }, [stopStream])
    useEffect(() => onWorkspaceSwitch(async () => {
        // Always, also with no picture up: it ends the wish to have one, so a
        // camera never reopens by itself in the other workspace.
        live.current.stopStream()
        const st = useDroneStore.getState()
        if (st.mode !== 'manual-control') {
            getSocket().emit('set_analysis_mode', { mode: 'manual-control' })
            st.setMode('manual-control')
        }
        st.setCvResults(null)
        if (st.telemetryStatus !== 'disconnected') await disconnectTelemetryLink()
    }), [])
    return null
}

// Customer-only accounts with live access open only the session pages.
function StaffOnlyPathGuard() {
    const { isCustomer } = useAccess()
    const pathname = usePathname()
    const router = useRouter()
    const blocked = isCustomer && isStaffOnlyPath(pathname)
    useEffect(() => { if (blocked) router.replace('/fly') }, [blocked, router])
    return null
}

// The console entry point, for whoever can open /admin: staff (the HYRAK
// console) and customer owners and admins (the organization console). Its
// own tab, as the console page asks: a founder's console marks its socket
// session as admin, which must never be this flying tab's session.
function ConsoleLink() {
    const { user, workspaces } = useAccess()
    if (!user || !hasConsoleAccess(user, workspaces)) return null
    return (
        <a href="/admin" target="_blank" rel="noopener" title="Console (opens in a new tab)" className={RAIL_ITEM}>
            <span className={cn(RAIL_ICON, RAIL_ICON_IDLE)}><Building2 size={20} /></span>
            <span className={RAIL_LABEL}>Console</span>
        </a>
    )
}

// Rail items: the icon sits in a pill that fills with the accent wash when
// the space is open; the word under it stays quiet.
const RAIL_ITEM = 'group flex min-w-0 flex-1 flex-col items-center justify-center gap-1 py-1.5 outline-none md:w-full md:flex-none'
const RAIL_ICON = 'flex h-8 w-14 items-center justify-center rounded-full transition-colors duration-[140ms] group-focus-visible:ring-2 group-focus-visible:ring-app-accent'
const RAIL_ICON_IDLE = 'text-app-text-muted group-hover:bg-app-surface-2 group-hover:text-app-text'
const RAIL_ICON_ACTIVE = 'bg-app-accent-soft text-app-selected-ink'
const RAIL_LABEL = 'whitespace-nowrap text-[12px] font-semibold leading-none text-app-text-muted group-hover:text-app-text'

function PlatformNav() {
    const { isCustomer } = useAccess()
    const pathname = usePathname()
    const router = useRouter()
    const { isStreaming, stopStream } = useWebRTCContext()
    const setMode = useDroneStore(s => s.setMode)
    const setCvResults = useDroneStore(s => s.setCvResults)
    const [pendingHref, setPendingHref] = useState<string | null>(null)

    function handleNavClick(href: string, e: React.MouseEvent) {
        const onModulesPage = pathname === '/modules' || pathname.startsWith('/modules/')
        if (isStreaming && onModulesPage && href !== pathname) {
            e.preventDefault()
            setPendingHref(href)
        }
    }

    function handleLeave() {
        stopStream()
        getSocket().emit('set_analysis_mode', { mode: 'manual-control' })
        setMode('manual-control')
        setCvResults(null)
        router.push(pendingHref!)
        setPendingHref(null)
    }

    function handleStay() {
        setPendingHref(null)
    }

    const item = ({ href, label, icon: Icon }: typeof NAV[number], extra?: string) => {
        const active = pathname === href || pathname.startsWith(href + '/')
        return (
            <Link key={href} href={href} title={label} onClick={e => handleNavClick(href, e)}
                aria-current={active ? 'page' : undefined} className={cn(RAIL_ITEM, extra)}>
                <span className={cn(RAIL_ICON, active ? RAIL_ICON_ACTIVE : RAIL_ICON_IDLE)}>
                    <Icon size={20} strokeWidth={active ? 2.4 : 2} />
                </span>
                <span className={cn(RAIL_LABEL, active && '!text-app-text font-bold')}>{label}</span>
            </Link>
        )
    }
    const settingsActive = pathname === '/settings' || pathname.startsWith('/settings/')

    return (
        <>
            {/* A side rail from 768px up; below that a bottom tab bar, so the
                rail never eats a phone's width. */}
            <aside
                aria-label="Main"
                className={cn(
                    'order-last flex shrink-0 flex-row items-stretch justify-around gap-0.5 border-t border-app-border px-1 py-1',
                    'md:order-none md:w-[76px] md:flex-col md:items-center md:justify-start md:gap-1.5 md:border-t-0 md:border-r md:px-0 md:py-3',
                )}
                style={{ background: 'hsl(var(--app-sidebar))' }}
            >
                <div className="mb-3 hidden p-2 md:block" title="Hyrak Autonomy">
                    <Image src="/brand/icon-dark.png" alt="Hyrak" width={26} height={26} className="dark:hidden" />
                    <Image src="/brand/icon.png" alt="Hyrak" width={26} height={26} className="hidden dark:block" />
                </div>

                {NAV.map(n => item(n))}

                {!isCustomer && (
                    <>
                        <span aria-hidden className="my-1.5 hidden h-px w-8 bg-app-border md:block" />
                        {NAV_STAFF.map(n => item(n, 'max-md:hidden'))}
                    </>
                )}

                {/* Foot of the rail: console, settings, then the account menu
                    (who is signed in, workspace, sign out). */}
                <div className="hidden w-full flex-col items-center gap-1.5 md:mt-auto md:flex">
                    <ConsoleLink />
                </div>
                <Link href="/settings" title="Settings" onClick={e => handleNavClick('/settings', e)}
                    aria-current={settingsActive ? 'page' : undefined} className={RAIL_ITEM}>
                    <span className={cn(RAIL_ICON, settingsActive ? RAIL_ICON_ACTIVE : RAIL_ICON_IDLE)}><Settings size={20} /></span>
                    <span className={cn(RAIL_LABEL, settingsActive && '!text-app-text font-bold')}>Settings</span>
                </Link>
                <AccountMenu normal={false} />
            </aside>

            {/* Navigation guard popup */}
            {pendingHref && (
                <div
                    style={{
                        position: 'fixed', inset: 0, zIndex: 100,
                        background: 'rgba(10,14,20,0.45)',
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}
                    onClick={handleStay}
                >
                    <div
                        style={{
                            background: 'hsl(var(--app-surface))',
                            border: '1px solid hsl(var(--app-border))',
                            borderRadius: 14, padding: 24,
                            maxWidth: 360, width: 'calc(100% - 32px)',
                            display: 'flex', flexDirection: 'column', gap: 16,
                            boxShadow: 'var(--app-shadow)',
                        }}
                        role="alertdialog" aria-modal="true" aria-labelledby="nav-guard-title"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                            <div style={{
                                width: 40, height: 40, borderRadius: 10,
                                background: 'var(--app-warn-soft)',
                                display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
                            }}>
                                <AlertTriangle size={20} style={{ color: 'var(--app-warn)' }} />
                            </div>
                            <div>
                                <p id="nav-guard-title" style={{
                                    fontSize: 18, fontWeight: 700,
                                    color: 'hsl(var(--app-text))',
                                }}>
                                    Analysis is running
                                </p>
                                <p style={{
                                    fontSize: 13, color: 'hsl(var(--app-text-muted))',
                                    marginTop: 2,
                                }}>
                                    Leaving stops it.
                                </p>
                            </div>
                        </div>

                        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                            <Button variant="outline" onClick={handleStay}
                                className="h-9 px-3 text-[14px]" autoFocus>
                                Stay
                            </Button>
                            <Button variant="destructive" onClick={handleLeave}
                                className="h-9 px-3 text-[14px] font-semibold">
                                Stop and leave
                            </Button>
                        </div>
                    </div>
                </div>
            )}
        </>
    )
}

export default function PlatformLayout({ children }: { children: React.ReactNode }) {
    // Every platform page is behind the login: no token, or a token the
    // server no longer accepts, goes to /login. The socket is not opened
    // until the check passes, so a signed-out tab never hits the server
    // with an empty credential. The landing page (/) stays public.
    //
    // Customer-only accounts get in when they can view a workspace (docs/
    // ACCESS_MODEL.md section 8a); without one they go to /account.
    const gate = useAuthGate('live')
    const mounted = useHydrated()
    const statusBarOn = useClientValueOn(STATUSBAR_CHANGE_EVENT, getStatusBarEnabled, false)
    const swarmEnabled = useSwarmStore(s => s.enabled)
    const { isCustomer } = useAccess()
    const pathname = usePathname()

    // ONE status bar for every page (docs/DESIGN_SYSTEM.md section 10), with
    // the same contents everywhere. The Settings toggle only hides its
    // readings (GPS, battery, altitude, timer); the bar itself, with Hold,
    // RTL, Land and Kill, is never hidden by it. Normal mode keeps its own
    // plain shell: the bar shows on Fly there, and Normal mode's Command
    // (SimpleCommand) has its own controls.
    const onFly = pathname === '/fly' || pathname.startsWith('/fly/')
    // Fly fills the window edge to edge; the other spaces keep a margin.
    // A host shell (the handheld) draws the navigation and status bar itself.
    const { embed } = useEmbed()
    // The inline boot script knows nothing of the host's scale; apply it
    // once the page knows it is embedded.
    const fullBleed = ['/fly', '/mission'].some(p => pathname === p || pathname.startsWith(p + '/'))

    if (gate !== 'ok') {
        return (
            <div className="flex h-full items-center justify-center"
                style={{ background: 'hsl(var(--app-bg))', color: 'hsl(var(--app-text-muted))' }}>
                <span role="status" style={{ fontSize: 13 }}>Checking sign-in</span>
            </div>
        )
    }

    return (
        <TooltipProvider>
            <DroneConnection />
            <StaffOnlyPathGuard />
            <WebRTCProvider>
                <WorkspaceSwitchTeardown />
                <div
                    className="flex h-full flex-col overflow-hidden md:flex-row"
                    style={{ background: 'hsl(var(--app-bg))', color: 'hsl(var(--app-text))' }}
                >
                    {!embed && <PlatformNav />}
                    {/* Column to the right of the sidebar - status bar stays out of
                        the sidebar/logo area and persists across tab navigation
                        since this layout mounts once for the whole route group. */}
                    <div className="flex min-h-0 min-w-0 flex-col flex-1 overflow-hidden">
                        {/* Fly always keeps its bar: the safety actions never leave the
                            flying screen, whatever a host shell asks for. */}
                        {mounted && (!embed || onFly) && <StatusBar details={statusBarOn} />}
                        <FlightAlerts />
                        <ZoneBanner />
                        <CommandRefusalBanner />
                        <TakeoverBanner />
                        <RuleToasts />
                        <main className={cn('min-h-0 flex-1 overflow-hidden', !fullBleed && 'p-3 md:p-4')}>
                            {/* A staff-only page never renders for a customer,
                                not even for the frame before the redirect. */}
                            {isCustomer && isStaffOnlyPath(pathname) ? null : children}
                        </main>
                    </div>
                    {/* Fly shows the fleet inside its own side column, under the swarm
                        switch, so turning swarm on there never opens a new column. */}
                    {mounted && swarmEnabled && !isCustomer && !onFly && <FleetAside />}
                </div>
                <UpdatePrompt />
                <LocalLinkPanel />
                {/* On the handheld, a page on the unit's own backend links
                    through the RF bridge, so no agent there. Its AI page talks
                    to the cloud: the agent is what relays the radio to it. */}
                {(!IS_EDGE || (mounted && !isLocalServer())) && <AutoConnectAgent />}
            </WebRTCProvider>
        </TooltipProvider>
    )
}

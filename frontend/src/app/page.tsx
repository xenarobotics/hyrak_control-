'use client'

// The app's front door. hyrak.com's Autonomy page sends visitors here
// ("Try it now", through the site's hyrak.com/app redirect), so this page
// wears the site's look (landing.module.css) rather than the app chrome,
// then hands off: the browser app, or the desktop download. Copy rules shared with the site: no labels above headings, no
// chips, no arrows on buttons, never headline AI.

import { useEffect, useState } from 'react'
import Image from 'next/image'
import Link from 'next/link'
import {
    detectPlatform, resolveLatestAsset, formatBytes,
    PLATFORM_LABELS, PLATFORM_OPTIONS, type Platform, type ReleaseAsset,
} from '@/lib/desktopReleases'
import { getToken } from '@/lib/auth'
import { useClientValue, useHydrated } from '@/hooks/useClientValue'
import s from './landing.module.css'

const SITE = 'https://hyrak.com'
const SITE_AUTONOMY = `${SITE}/autonomy`

function DesktopDownload() {
    const mounted = useHydrated()
    const detected = useClientValue<Platform>(detectPlatform, 'windows')
    const [picked, setPicked] = useState<Platform | null>(null)
    const platform = picked ?? detected
    // Which platform the asset was resolved FOR: loading is simply "the
    // answer on hand is not for the platform on screen", so switching
    // platforms needs no reset step.
    const [resolved, setResolved] = useState<{ platform: Platform; asset: ReleaseAsset | null } | null>(null)
    const loading = resolved?.platform !== platform
    const asset = loading ? null : resolved.asset

    useEffect(() => {
        if (!mounted) return
        let alive = true
        resolveLatestAsset(platform).then(a => { if (alive) setResolved({ platform, asset: a }) })
        return () => { alive = false }
    }, [platform, mounted])

    const linux = platform === 'linux' || platform === 'linux-arm64'

    return (
        <section id="desktop" className={s.way} aria-labelledby="desktop-title">
            <h2 id="desktop-title" className={s.wayTitle}>Desktop app</h2>
            <p className={s.wayText}>
                For simulators, swarms, air units and network cameras. Updates itself.
            </p>
            <div className={s.row}>
                <select
                    className={s.select}
                    aria-label="Platform"
                    value={platform}
                    onChange={e => setPicked(e.target.value as Platform)}
                    disabled={!mounted}
                >
                    {PLATFORM_OPTIONS.map(p => (
                        <option key={p} value={p}>{PLATFORM_LABELS[p]}</option>
                    ))}
                </select>
                {/* A real link only when a build resolved; `download` saves
                    the file on this page instead of navigating away. */}
                {asset ? (
                    <a href={asset.url} download className={s.btn}>
                        Download{asset.sizeBytes ? ` (${formatBytes(asset.sizeBytes)})` : ''}
                    </a>
                ) : (
                    <button type="button" disabled className={s.btnDisabled}>
                        {mounted && loading ? 'Finding the latest build' : 'No build for this platform yet'}
                    </button>
                )}
            </div>
            {asset && linux && (
                <p className={s.hint}>
                    First run: <span className={s.code}>chmod +x {asset.fileName} && ./{asset.fileName}</span>
                </p>
            )}
        </section>
    )
}

function BrowserWay({ signedIn }: { signedIn: boolean }) {
    return (
        <section className={s.way} aria-labelledby="browser-title">
            <h2 id="browser-title" className={s.wayTitle}>In the browser</h2>
            <p className={s.wayText}>
                One drone, its camera and radio. Nothing to install.
            </p>
            <div className={s.row}>
                <Link href="/fly" className={s.btn}>{signedIn ? 'Open Fly' : 'Sign in'}</Link>
                {/* Accounts are invite-only: hyrak.com's "Try it now" must
                    not dead-end at a sign-in form nobody can use. */}
                {!signedIn && <a href={`${SITE}/contact`} className={s.btnGhost}>Request access</a>}
            </div>
        </section>
    )
}

export default function LandingPage() {
    // Read after hydration so the server render and the first client render
    // agree; the token lives in localStorage.
    const signedIn = useClientValue<boolean>(() => !!getToken(), false)

    return (
        <div className={s.page}>
            <header className={s.nav}>
                <a href={SITE} className={s.brand} aria-label="Hyrak home">
                    <Image src="/brand/icon-dark.png" alt="" width={26} height={26} className="dark:hidden" />
                    <Image src="/brand/icon.png" alt="" width={26} height={26} className="hidden dark:block" />
                    <span>Hyrak</span>
                </a>
                <nav className={s.navLinks} aria-label="Site">
                    <a href={SITE_AUTONOMY} className={s.navLink}>About Autonomy</a>
                    {!signedIn && <Link href="/login" className={s.navLink}>Sign in</Link>}
                </nav>
            </header>

            <main className={s.main}>
                <section className={s.hero}>
                    <h1 className={s.wordmark}>Autonomy</h1>
                    <p className={s.lead}>
                        Off-board computing for your drones. Fly, plan missions and process live video from one place.
                    </p>
                    <div className={s.actions}>
                        <Link href="/fly" className={s.btn}>Open in browser</Link>
                        <a href="#desktop" className={s.btnGhost}>Get the desktop app</a>
                    </div>
                </section>

                <div className={s.ways}>
                    <BrowserWay signedIn={signedIn} />
                    <DesktopDownload />
                </div>
            </main>

            <footer className={s.foot}>
                <span>Same account and missions in the browser and the app.</span>
                <span className={s.footLinks}>
                    <a href={`${SITE_AUTONOMY}#plans`}>Plans</a>
                    <a href={`${SITE}/support/autonomy`}>Support</a>
                    <a href={SITE}>hyrak.com</a>
                </span>
            </footer>
        </div>
    )
}

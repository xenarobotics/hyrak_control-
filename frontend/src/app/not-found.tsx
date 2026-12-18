import Link from 'next/link'

// Shown for any unknown address (typed URLs like /fleet or /support). Uses the
// app's theme tokens so it follows light, dark, midnight and hyrak, instead of
// the unstyled Next default.
export default function NotFound() {
    return (
        <main className="min-h-dvh flex items-center justify-center bg-app-bg text-app-text px-6">
            <div className="max-w-sm text-center flex flex-col items-center gap-3">
                <h1 className="text-[22px] font-bold">Page not found</h1>
                <p className="text-[14px] text-app-text-muted">
                    This address does not exist in Hyrak Autonomy. It may have moved.
                </p>
                <div className="flex gap-2 mt-2">
                    <Link href="/fly" className="hy-pill">Open Fly</Link>
                    <Link href="/" className="hy-pill">Home</Link>
                </div>
            </div>
        </main>
    )
}

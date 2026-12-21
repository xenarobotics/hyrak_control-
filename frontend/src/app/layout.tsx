import type { Metadata } from 'next'
import { fontVariables } from '@/fonts'
import { ThemeProvider } from '@/lib/theme'
import './globals.css'
import { EmbedScale } from '@/components/layout/EmbedScale'

export const metadata: Metadata = {
  title: 'Hyrak Autonomy',
  description: 'Cloud-native drone intelligence',
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Apply the saved theme before first paint (no flash). A plain
            inline script in the SSR head runs synchronously before paint;
            next/script's beforeInteractive doesn't support inline code.
            suppressHydrationWarning keeps React from diffing it. */}
        <script
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html:
              "try{var t=localStorage.getItem('theme');var d=document.documentElement;if(t!=='dark'&&t!=='midnight'&&t!=='light')t='hyrak';if(t==='light'){d.classList.add('light');d.style.colorScheme='light'}else{d.classList.add('dark');if(t!=='dark')d.classList.add(t);d.style.colorScheme='dark'}var f=localStorage.getItem('hyrak-ui-font');if(f&&f!=='default')d.dataset.font=f;var z=Number(localStorage.getItem('hyrak-ui-zoom'));if(z&&z!==100)d.style.zoom=String(z/100);var ts=localStorage.getItem('hyrak-ui-textsize');if(ts&&ts!=='default')d.dataset.fontsize=ts}catch(e){}",
          }}
        />
      </head>
      <body className={`${fontVariables} antialiased`} suppressHydrationWarning>
        <ThemeProvider>
          <EmbedScale />
          {children}
        </ThemeProvider>
      </body>
    </html>
  )
}
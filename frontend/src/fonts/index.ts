// The app's typefaces, served from this repo. next/font/google downloads them
// at build time, so a build with no internet failed and took the site down
// with it (2026-12-21: the server rebooted before its Wi-Fi was up).
//
// Each family is three faces: the basic Latin file (here, preloaded), its
// extended Latin file and the size-matched Arial fallback (both fonts.css).
// next/font needs literal arguments, hence the repetition.
import localFont from 'next/font/local'
import './fonts.css'

const geistSans = localFont({
  src: './geist.woff2', weight: '100 900', variable: '--font-geist-sans', adjustFontFallback: false,
  fallback: ['Geist Ext', 'Geist Fallback Metrics'],
})

const geistMono = localFont({
  src: './geist-mono.woff2', weight: '100 900', variable: '--font-geist-mono', adjustFontFallback: false,
  fallback: ['Geist Mono Ext', 'Geist Mono Fallback Metrics'],
})

const ubuntu = localFont({
  src: [
    { path: './ubuntu-400.woff2', weight: '400' },
    { path: './ubuntu-500.woff2', weight: '500' },
    { path: './ubuntu-700.woff2', weight: '700' },
  ],
  variable: '--font-ubuntu', adjustFontFallback: false,
  fallback: ['Ubuntu Ext', 'Ubuntu Fallback Metrics'],
})

const inter = localFont({
  src: './inter.woff2', weight: '100 900', variable: '--font-inter', adjustFontFallback: false,
  fallback: ['Inter Ext', 'Inter Fallback Metrics'],
})

const nunito = localFont({
  src: './nunito.woff2', weight: '200 1000', variable: '--font-nunito', adjustFontFallback: false,
  fallback: ['Nunito Ext', 'Nunito Fallback Metrics'],
})

// Normal mode's typeface: designed by the Braille Institute for readers with
// low vision - unambiguous letter shapes (I/l/1, O/0) at a glance.
const atkinson = localFont({
  src: './atkinson.woff2', weight: '400 800', variable: '--font-atkinson', adjustFontFallback: false,
  fallback: ['Atkinson Hyperlegible Next Ext', 'system-ui', 'sans-serif'],
})

/** Every --font-* variable globals.css uses; goes on <body>. */
export const fontVariables = [geistSans, geistMono, ubuntu, inter, nunito, atkinson].map(f => f.variable).join(' ')

import type { NextConfig } from "next";

// HYRAK_BUILD=edge: the build for the handheld ground unit and the offline
// desktop. Built on a PC and copied to the device, so it is a self-contained
// "standalone" server (node server.js), kept in its own folder so it never
// touches a dev server's .next. Images are served as they are: the image
// optimiser needs a native library built for the build PC's CPU, not the
// device's, and the only images are small brand files.
const edge = process.env.HYRAK_BUILD === 'edge'

// HYRAK_DIST: which of the two production build folders to build into or
// serve (scripts/build-prod.sh), so a failed build never touches the live one.
// Each has its own tsconfig: with both folders' generated route types in one,
// a page deleted since the other build would fail this one's type check.
const slot = /^\.next-[ab]$/.test(process.env.HYRAK_DIST ?? '') ? process.env.HYRAK_DIST : undefined

const nextConfig: NextConfig = {
    // Next's dev badge sat on the rail's Account button.
    devIndicators: { position: 'bottom-right' },
  reactCompiler: true,
  // The page knows it is the handheld's own build (lib/edge.ts).
  env: { NEXT_PUBLIC_HYRAK_EDGE: edge ? '1' : '' },
  // Cesium assets are copied to public/cesium via postinstall script
  turbopack: {},
  // Allow external hostnames to reach the dev server (e.g. Cloudflare Tunnel)
  allowedDevOrigins: ['dev.xenarobotics.com'],
  // Fly and Command are one page since 2026-12: old links and bookmarks to
  // /command land on it, query string (the handheld's embed flags) included.
  redirects: async () => [{ source: '/command', destination: '/fly', permanent: false }],
  ...(slot && !edge ? { distDir: slot, typescript: { tsconfigPath: `tsconfig${slot}.json` } } : {}),
  ...(edge ? {
    output: 'standalone' as const,
    distDir: '.next-edge',
    images: { unoptimized: true },
  } : {}),
};

export default nextConfig;

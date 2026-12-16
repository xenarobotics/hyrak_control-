import type { NextConfig } from "next";

// HYRAK_BUILD=edge: the build for the handheld ground unit and the offline
// desktop. Built on a PC and copied to the device, so it is a self-contained
// "standalone" server (node server.js), kept in its own folder so it never
// touches a dev server's .next. Images are served as they are: the image
// optimiser needs a native library built for the build PC's CPU, not the
// device's, and the only images are small brand files.
const edge = process.env.HYRAK_BUILD === 'edge'

const nextConfig: NextConfig = {
    // Next's dev badge sat on the rail's Account button.
    devIndicators: { position: 'bottom-right' },
  reactCompiler: true,
  // Cesium assets are copied to public/cesium via postinstall script
  turbopack: {},
  // Allow external hostnames to reach the dev server (e.g. Cloudflare Tunnel)
  allowedDevOrigins: ['dev.xenarobotics.com'],
  // Fly and Command are one page since 2026-12: old links and bookmarks to
  // /command land on it, query string (the handheld's embed flags) included.
  redirects: async () => [{ source: '/command', destination: '/fly', permanent: false }],
  ...(edge ? {
    output: 'standalone' as const,
    distDir: '.next-edge',
    images: { unoptimized: true },
  } : {}),
};

export default nextConfig;

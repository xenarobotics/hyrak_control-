/**
 * Copy CesiumJS static assets to public/cesium
 * Run via: node scripts/copy-cesium.mjs
 */
import { cpSync, mkdirSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'

const require = createRequire(import.meta.url)
const cesiumPkg = dirname(require.resolve('cesium/package.json'))
const cesiumBuild = join(cesiumPkg, 'Build', 'Cesium')
// fileURLToPath, not a string replace: stripping 'file:///' left a relative
// path on Linux and macOS, so the assets landed under ./home/... instead.
const dest = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'cesium')

const folders = ['Workers', 'ThirdParty', 'Assets', 'Widgets']

mkdirSync(dest, { recursive: true })

for (const folder of folders) {
  const src = join(cesiumBuild, folder)
  const target = join(dest, folder)
  if (existsSync(src)) {
    mkdirSync(target, { recursive: true })
    cpSync(src, target, { recursive: true })
    console.log(`✓ Copied ${folder}`)
  } else {
    console.warn(`⚠ ${src} not found, skipping`)
  }
}

// Copy main Cesium.js bundle for script-tag loading
const cesiumJs = join(cesiumBuild, 'Cesium.js')
if (existsSync(cesiumJs)) {
  cpSync(cesiumJs, join(dest, 'Cesium.js'))
  console.log('✓ Copied Cesium.js')
}

console.log('Done copying Cesium assets to public/cesium/')

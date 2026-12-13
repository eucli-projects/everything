import assert from 'node:assert/strict'
import { cpSync, mkdirSync, symlinkSync } from 'node:fs'
import path from 'node:path'

// The project and its linked worktrees use the same native backend, but a
// worktree may have no node_modules. Only the UI inputs come from this tree.
export function prepareWebRoot(repo, temp, modules) {
  assert.ok(path.isAbsolute(temp) && path.resolve(temp) === path.resolve(process.env.EUCLI_INST_TEMP_DIR))
  assert.ok(path.isAbsolute(modules) && path.basename(modules) === 'node_modules')
  const web = path.join(temp, 'ui')
  mkdirSync(web)
  for (const name of ['src', 'index.html', 'package.json', 'tsconfig.json', 'vite.config.ts',
    'vitest.config.ts', 'vitest.property.config.ts', 'scripts/lib/launch-config.mjs']) {
    cpSync(path.join(repo, name), path.join(web, name), { recursive: true, errorOnExist: true, force: false })
  }
  symlinkSync(modules, path.join(web, 'node_modules'), 'junction')
  return web
}

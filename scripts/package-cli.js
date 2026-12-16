import { chmodSync, copyFileSync, writeFileSync } from 'node:fs'
import {
  name,
  version,
  description,
  license,
  repository,
  dependencies,
  engines
} from '../package.json' with { type: 'json' }

const manifest = {
  name,
  version,
  description,
  license,
  repository,
  dependencies,
  engines,
  type: 'module',
  bin: { ci: 'ci.js' },
  files: ['ci.js']
}

writeFileSync('dist/npm/package.json', JSON.stringify(manifest, null, 2))

chmodSync('dist/npm/ci.js', 0o755)

for (const file of ['LICENSE', 'README.md']) copyFileSync(file, `dist/npm/${file}`)

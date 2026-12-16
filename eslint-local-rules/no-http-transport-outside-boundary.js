/**
 * @fileoverview Keep the real network client at the documented runtime boundaries.
 *
 * Layers require `HttpClient.HttpClient`; only the boundary files (option `allowedFiles`;
 * `merge-queue`'s default: its process entries, `src/main.ts` and `scripts/*\/main.ts`) build a
 * transport, so one place selects the outside world (AGENTS.md, "HTTP client boundary"). From web,
 * whose seam modules the rule's own corpus passes as options.
 */

import path from 'node:path'

// Seam modules plus the two socket-policy exceptions (custom public-DNS agents). The Effect UI
// app's entry module is its runtime boundary: it provides the platform Layers (`src/app/main.ts`).
const DEFAULT_ALLOWED = ['^src/main\\.ts$', '^scripts/[^/]+/main\\.ts$']

// Every real Node/fetch transport layer or constructor, not only the ones in use today.
const NODE_TRANSPORTS = new Set([
  'layerNodeHttp',
  'layerNodeHttpNoAgent',
  'layerUndici',
  'layerUndiciNoDispatcher',
  'makeNodeHttp',
  'makeUndici'
])

const FETCH_TRANSPORTS = new Set(['layer'])

// `@effect/platform-bun`'s client is the fetch one, re-exported, plus its options layer.
const BUN_TRANSPORTS = new Set(['layer', 'layerOptions'])

const FORBIDDEN_MEMBERS = new Map([
  ['NodeHttpClient', NODE_TRANSPORTS],
  ['FetchHttpClient', FETCH_TRANSPORTS],
  ['BunHttpClient', BUN_TRANSPORTS]
])

const FORBIDDEN_IMPORTS = new Map([
  ['@effect/platform-node/NodeHttpClient', NODE_TRANSPORTS],
  ['effect/http/FetchHttpClient', FETCH_TRANSPORTS],
  ['@effect/platform-bun/BunHttpClient', BUN_TRANSPORTS]
])

const FIXTURE_ROOT = /^eslint-local-rules\/fixtures\/(?:valid|invalid)\//

// Repository-relative path; committed rule fixtures are checked as if rooted at the repository.
const scopedPath = (filename, cwd) =>
  path.relative(cwd, filename).split(path.sep).join('/').replace(FIXTURE_ROOT, '')

const isBoundaryCheckedFile = (file, allowed) =>
  (file.startsWith('src/') || file.startsWith('scripts/')) &&
  !file.endsWith('.test.ts') &&
  !file.endsWith('.test.tsx') &&
  !allowed.some(pattern => pattern.test(file))

const propertyName = node => {
  if (node.computed === false && node.property.type === 'Identifier') return node.property.name

  if (node.computed === true && node.property.type === 'Literal') return String(node.property.value)

  return undefined
}

const specifierName = node => {
  if (node.type === 'Identifier') return node.name

  if (node.type === 'Literal') return String(node.value)

  return undefined
}

export const noHttpTransportOutsideBoundary = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow building the real HTTP transport outside the runtime-boundary seam',
      category: 'Best Practices',
      recommended: true
    },
    messages: {
      noTransport: [
        '{{name}} builds the real network client outside a runtime boundary.',
        'Require HttpClient.HttpClient in layers, and provide the transport in a process entry',
        '(main.ts). See AGENTS.md'
      ].join(' ')
    },
    schema: [
      {
        type: 'object',
        properties: { allowedFiles: { type: 'array', items: { type: 'string' } } },
        additionalProperties: false
      }
    ]
  },
  create(context) {
    const filename = context.filename ?? context.getFilename()
    const cwd = context.cwd ?? process.cwd()
    const options = context.options[0] ?? {}
    const allowed = (options.allowedFiles ?? DEFAULT_ALLOWED).map(pattern => new RegExp(pattern))

    if (!isBoundaryCheckedFile(scopedPath(filename, cwd), allowed)) {
      return {}
    }

    const checkSpecifiers = (source, specifiers, importedOf) => {
      const forbidden = FORBIDDEN_IMPORTS.get(String(source))

      if (forbidden === undefined) return

      for (const specifier of specifiers) {
        const name = importedOf(specifier)

        if (name !== undefined && forbidden.has(name)) {
          context.report({
            node: specifier,
            messageId: 'noTransport',
            data: { name: `${name} imported from ${String(source)}` }
          })
        }
      }
    }

    return {
      MemberExpression(node) {
        if (node.object.type !== 'Identifier') return

        const forbidden = FORBIDDEN_MEMBERS.get(node.object.name)
        const name = propertyName(node)

        if (forbidden !== undefined && name !== undefined && forbidden.has(name)) {
          context.report({
            node,
            messageId: 'noTransport',
            data: { name: `${node.object.name}.${name}` }
          })
        }
      },
      ImportDeclaration(node) {
        checkSpecifiers(node.source.value, node.specifiers, specifier =>
          specifier.type === 'ImportSpecifier' ? specifierName(specifier.imported) : undefined
        )
      },
      VariableDeclarator(node) {
        if (node.id.type !== 'ObjectPattern' || node.init?.type !== 'Identifier') return

        const forbidden = FORBIDDEN_MEMBERS.get(node.init.name)

        if (forbidden === undefined) return

        for (const property of node.id.properties) {
          const name = property.type === 'Property' ? specifierName(property.key) : undefined

          if (name !== undefined && forbidden.has(name)) {
            context.report({
              node: property,
              messageId: 'noTransport',
              data: { name: `${node.init.name}.${name}` }
            })
          }
        }
      },
      ExportAllDeclaration(node) {
        const source = String(node.source.value)

        if (FORBIDDEN_IMPORTS.has(source)) {
          context.report({
            node,
            messageId: 'noTransport',
            data: { name: `export * from ${source}` }
          })
        }
      },
      ExportNamedDeclaration(node) {
        if (node.source === null) return

        checkSpecifiers(node.source.value, node.specifiers, specifier =>
          specifierName(specifier.local)
        )
      }
    }
  }
}

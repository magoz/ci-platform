/**
 * @fileoverview An error class another module can import is a Schema.TaggedError.
 *
 * `Data.TaggedError` has no Schema guard or codec, so a shared error built with it cannot be
 * checked with `Schema.is` or crossed over a boundary. It stays file-private; an exported error
 * class is a `Schema.TaggedError` (patterns/EFFECT_BEST_PRACTICES.md). What it
 * matches and its limits are in eslint-local-rules/AGENTS.md.
 */

const DATA_MODULE = 'effect/Data'

const METHOD = 'TaggedError'

const nameOf = node => {
  if (node.type === 'Identifier') return node.name

  return node.type === 'Literal' ? String(node.value) : undefined
}

const propertyName = node => {
  if (!node.computed) return node.property.type === 'Identifier' ? node.property.name : undefined

  return node.property.type === 'Literal' ? String(node.property.value) : undefined
}

export const noExportedDataTaggedError = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow exporting a Data.TaggedError class; shared errors are Schema.TaggedError',
      category: 'Best Practices',
      recommended: true
    },
    messages: {
      exported: [
        '{{name}} is a Data.TaggedError another module can import. Keep it file-private, or make',
        "the shared error a Schema.TaggedError (in the owner's errors.ts).",
        'See patterns/EFFECT_BEST_PRACTICES.md'
      ].join(' ')
    },
    schema: []
  },
  create(context) {
    // `Data` always counts, like the other Effect-member rules; imports add their local aliases.
    const namespaces = new Set(['Data'])
    const functions = new Set()

    // Local name of each Data.TaggedError class, and the node to report when it is exported.
    const classes = new Map()
    const exported = []

    const isTaggedErrorCall = node => {
      if (node?.type !== 'CallExpression') return false

      const callee = node.callee

      if (callee.type === 'Identifier') return functions.has(callee.name)

      return (
        callee.type === 'MemberExpression' &&
        callee.object.type === 'Identifier' &&
        namespaces.has(callee.object.name) &&
        propertyName(callee) === METHOD
      )
    }

    const report = (node, name) => {
      context.report({ node, messageId: 'exported', data: { name } })
    }

    const isExportStatement = node =>
      node?.type === 'ExportNamedDeclaration' || node?.type === 'ExportDefaultDeclaration'

    const visitClass = node => {
      if (!isTaggedErrorCall(node.superClass)) return

      // `const X = class [Y] extends …` binds the class to the declarator's name, not its own.
      const declarator = node.parent?.type === 'VariableDeclarator' ? node.parent : undefined

      const id =
        declarator === undefined
          ? (node.id ?? undefined)
          : declarator.id.type === 'Identifier'
            ? declarator.id
            : undefined

      const name = id?.name ?? 'The default export'

      if (id !== undefined) classes.set(id.name, node)

      const statement = declarator === undefined ? node.parent : declarator.parent.parent

      if (isExportStatement(statement)) exported.push([node, name])
    }

    return {
      Program(program) {
        for (const statement of program.body) {
          if (statement.type !== 'ImportDeclaration') continue

          for (const specifier of statement.specifiers) {
            const imported =
              specifier.type === 'ImportSpecifier' ? nameOf(specifier.imported) : undefined

            if (statement.source.value === 'effect' && imported === 'Data') {
              namespaces.add(specifier.local.name)
            }

            if (statement.source.value === DATA_MODULE) {
              if (specifier.type === 'ImportNamespaceSpecifier') {
                namespaces.add(specifier.local.name)
              }

              if (imported === METHOD) functions.add(specifier.local.name)
            }
          }
        }
      },
      ClassDeclaration: visitClass,
      ClassExpression: visitClass,
      // `export { X }`, `export { X as Y }` and `export default X` of a class declared in the file.
      ExportSpecifier(node) {
        if (node.parent.source === null || node.parent.source === undefined) {
          exported.push([undefined, nameOf(node.local), node])
        }
      },
      ExportDefaultDeclaration(node) {
        if (node.declaration.type === 'Identifier') {
          exported.push([undefined, node.declaration.name, node])
        }
      },
      'Program:exit'() {
        for (const [classNode, name, reference] of exported) {
          if (classNode !== undefined) {
            report(classNode, name)
          } else if (classes.has(name)) {
            report(reference, name)
          }
        }
      }
    }
  }
}

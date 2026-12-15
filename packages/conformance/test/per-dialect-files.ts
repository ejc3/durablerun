import { type Node, parseSync, visitorKeys } from 'oxc-parser'

/**
 * Which test files run their cases once for each selected dialect, read from a file's
 * syntax tree. A regular expression over the text read an import wrongly in six shapes: a
 * comment that holds a brace, a comment between `import` and the brace, a commented-out
 * import, an import inside a template string, a default import and a namespace import. A
 * parser reads none of them wrongly, because a comment and a string are not imports to it.
 */

/** What a test file imports to run once for each selected dialect. */
export const SELECTS: readonly string[] = [
  'SELECTED_DIALECT_FIXTURES',
  'selectedDialects',
  'SELECTED',
  'parseDialectSelection',
]

/** The variable those read. A test file that reads it takes the selection itself. */
export const SELECTION_VARIABLE = 'DURABLERUN_CONFORMANCE_DIALECTS'

type Tree = Node & Record<string, unknown>

/** The name a node names: an identifier's, or the text of a string literal. */
function nameOf(node: unknown): string | undefined {
  if (node === null || typeof node !== 'object') return undefined
  const { type, name, value } = node as { type?: string; name?: unknown; value?: unknown }
  if (type === 'Identifier') return typeof name === 'string' ? name : undefined
  return type === 'Literal' && typeof value === 'string' ? value : undefined
}

/** A node with the parentheses and the `await` around it taken off. */
function bare(node: unknown): Tree | undefined {
  let at = node as Tree | undefined
  while (at?.type === 'AwaitExpression' || at?.type === 'ParenthesizedExpression') {
    at = (at.argument ?? at.expression) as Tree | undefined
  }
  return at
}

/** The name a member expression reads of its object, written `.name` or `['name']`. */
function memberName(node: Tree): string | undefined {
  const property = node.property as { type?: string } | undefined
  if (node.computed === true) return property?.type === 'Literal' ? nameOf(property) : undefined
  return nameOf(property)
}

/** The names an object pattern takes of what it destructures. */
const patternNames = (pattern: unknown): string[] =>
  (pattern as Tree | undefined)?.type === 'ObjectPattern'
    ? ((pattern as Tree).properties as Tree[]).flatMap((property) => nameOf(property.key) ?? [])
    : []

/**
 * Whether a test file takes the selection of dialects: it imports one of the names that
 * hold it, by name, through a namespace or from a dynamic import, or it reads the variable
 * the selection is set in. A type-only import counts, so a file is named too often and
 * never too seldom.
 */
export function selectsADialect(file: string, source: string): boolean {
  const syntax = parseSync(file, source)
  if (syntax.errors.length > 0) {
    throw new Error(`${file} does not parse: ${syntax.errors[0]?.message}`)
  }
  const namespaces = new Set<string>()
  const nodes: Tree[] = []
  const visit = (node: Tree): void => {
    nodes.push(node)
    for (const key of visitorKeys[node.type] ?? []) {
      const child = node[key]
      for (const each of Array.isArray(child) ? child : [child]) {
        if (each !== null && typeof each === 'object') visit(each as Tree)
      }
    }
  }
  visit(syntax.program as Tree)
  // The namespaces first, so a member read is known whichever comes first in the file.
  for (const node of nodes) {
    if (node.type !== 'ImportNamespaceSpecifier') continue
    const local = nameOf(node.local)
    if (local !== undefined) namespaces.add(local)
  }
  const selects = (name: string | undefined): boolean =>
    name !== undefined && SELECTS.includes(name)
  return nodes.some((node) => {
    // import { SELECTED } from, import { SELECTED as mine } from, import type { SELECTED } from
    if (node.type === 'ImportSpecifier') return selects(nameOf(node.imported))
    if (node.type === 'MemberExpression') {
      const object = bare(node.object)
      // support.SELECTED, where `support` is a namespace import
      if (object?.type === 'Identifier' && namespaces.has(nameOf(object) ?? '')) {
        return selects(memberName(node))
      }
      // (await import('./support.js')).SELECTED
      if (object?.type === 'ImportExpression') return selects(memberName(node))
      // process.env.DURABLERUN_CONFORMANCE_DIALECTS, with `?.` or `[...]` too
      return memberName(node) === SELECTION_VARIABLE
    }
    if (node.type === 'VariableDeclarator') {
      const names = patternNames(node.id)
      // const { SELECTED } = await import('./support.js'), or of a namespace
      const from = bare(node.init)
      const ofAModule =
        from?.type === 'ImportExpression' ||
        (from?.type === 'Identifier' && namespaces.has(nameOf(from) ?? ''))
      // const { DURABLERUN_CONFORMANCE_DIALECTS } = process.env
      return names.includes(SELECTION_VARIABLE) || (ofAModule && names.some(selects))
    }
    return false
  })
}

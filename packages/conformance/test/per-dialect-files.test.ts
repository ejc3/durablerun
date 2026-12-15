import { describe, expect, it } from 'vitest'
import { SELECTS, selectsADialect } from './per-dialect-files.js'

/**
 * The reader of which test files take the selection of dialects, held on the shapes of an
 * import and of a read of the variable. The case of enrollment.test.ts that holds the
 * one-dialect script's list rests on it: a shape it misreads is a per-dialect test file the
 * list can leave out with every gate green.
 */
const reads = (source: string): boolean => selectsADialect('a.test.ts', source)

const TAKES_THE_SELECTION: Readonly<Record<string, string>> = {
  'a named import': `import { QUEUE, SELECTED } from './support.js'`,
  'a renamed import': `import { SELECTED as dialects } from './support.js'`,
  'a type-only import': `import type { SELECTED_DIALECT_FIXTURES } from './fixtures.js'`,
  'a line comment inside the braces': `import {\n  QUEUE, // the queue every case writes to\n  SELECTED,\n} from './support.js'`,
  'a line comment that holds a closing brace': `import {\n  QUEUE, // the queue of {every} case\n  SELECTED,\n} from './support.js'`,
  'a block comment that holds a closing brace': `import {\n  QUEUE, /* see { a } */\n  SELECTED,\n} from './support.js'`,
  'a comment between import and the brace': `import /* per dialect */ { SELECTED } from './support.js'`,
  'a comment between the brace and from': `import { SELECTED } /* per dialect */ from './support.js'`,
  'an earlier comment that opens a brace after the word import': `// these cases import { the fixtures of each dialect\nimport { SELECTED } from './support.js'`,
  'a default import beside the braces': `import helper, { SELECTED } from './support.js'`,
  'a namespace import whose member is read': `import * as support from './support.js'\nfor (const dialect of support.SELECTED) dialect.length`,
  'a namespace beside a default, read in brackets': `import helper, * as support from './support.js'\nhelper(support['selectedDialects']())`,
  'a namespace that is destructured': `import * as support from './support.js'\nconst { SELECTED } = support`,
  'a dynamic import that is destructured': `const { SELECTED } = await import('./support.js')`,
  'a member of a dynamic import': `const dialects = (await import('./support.js')).SELECTED`,
  'lines that end in a carriage return': `import {\r\n  QUEUE, // q\r\n  SELECTED,\r\n} from './support.js'`,
  'a read of the variable': 'const list = process.env.DURABLERUN_CONFORMANCE_DIALECTS',
  'an optional read of the variable': 'const list = process.env?.DURABLERUN_CONFORMANCE_DIALECTS',
  'a read of the variable in brackets': `const list = process.env['DURABLERUN_CONFORMANCE_DIALECTS']`,
  'the variable destructured': 'const { DURABLERUN_CONFORMANCE_DIALECTS: list } = process.env',
}

const TAKES_NONE: Readonly<Record<string, string>> = {
  'an import of other names': `import { QUEUE, runCli } from './support.js'`,
  'a commented-out import': `// import { SELECTED } from './support.js'\nimport { QUEUE } from './support.js'`,
  'an import inside a block comment': `/* import { SELECTED } from './support.js' */\nimport { QUEUE } from './support.js'`,
  'an import inside a template string': 'const text = `import { SELECTED } from "./support.js"`',
  'an import inside a string': `const text = "import { SELECTED } from './support.js'"`,
  'a default import alone': `import SELECTED from './support.js'`,
  'a namespace import whose other member is read': `import * as support from './support.js'\nsupport.runCli()`,
  'a member of that name on another object': `const fixtures = { SELECTED: [] }\nfixtures.SELECTED.length`,
  'a name that only starts like one': `import { SELECTED_VERBS } from './support.js'`,
  'a re-export': `export { SELECTED } from './support.js'`,
  'the variable in a string': `const name = 'DURABLERUN_CONFORMANCE_DIALECTS'`,
  'another variable': 'const url = process.env.DURABLERUN_STORE_URL',
  'a read in brackets by a variable of that name': `const DURABLERUN_CONFORMANCE_DIALECTS = 'HOME'\nprocess.env[DURABLERUN_CONFORMANCE_DIALECTS]`,
}

describe('the reader of which test files run once for each selected dialect', () => {
  it('reads every shape of an import of the selection, and of a read of its variable, as taking it', () => {
    expect(
      Object.entries(TAKES_THE_SELECTION)
        .filter(([, source]) => !reads(source))
        .map(([shape]) => shape),
      'mutation-verdict:behavior:per-dialect-reader-finds-every-shape',
    ).toEqual([])
  })

  it('reads a comment, a string, a default import, a re-export and another name as taking none', () => {
    expect(
      Object.entries(TAKES_NONE)
        .filter(([, source]) => reads(source))
        .map(([shape]) => shape),
      'mutation-verdict:behavior:per-dialect-reader-reads-no-comment-or-string',
    ).toEqual([])
  })

  it('reads each of the names that hold the selection, and refuses a file that does not parse', () => {
    expect(SELECTS.filter((name) => !reads(`import { ${name} } from './support.js'`))).toEqual([])
    expect(() => reads('import { SELECTED from')).toThrow('a.test.ts does not parse')
  })
})

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CURRENT_SCHEMA_VERSION } from '@durablerun/store-libsql'
import { describe, expect, it } from 'vitest'
import { faulting, openCliDb, openerWrapping, recordingOpener, runCli } from './support.js'

/**
 * migrate is the one command that changes the schema, so it names its store again and asks
 * for --yes. Both refusals leave every table as it was. cli-dialects.test.ts runs the same
 * on every selected dialect.
 */
describe('migrate on libSQL', () => {
  it('without --yes prints the versions it would apply and changes nothing', async () => {
    const db = await openCliDb('libsql', 'migrate-yes', 9)
    try {
      const before = await db.dump()
      const run = await runCli(['migrate', '--target', db.target, '--json'], db.env)
      expect(
        { exit: run.exit, dumpUnchanged: (await db.dump()) === before },
        'mutation-verdict:behavior:cli-migrate-needs-yes',
      ).toEqual({ exit: 2, dumpUnchanged: true })
      expect(JSON.parse(run.stdout)).toMatchObject({
        error: { kind: 'confirmation-required' },
        from: 9,
        wouldApply: [10, 11, 12],
      })
      expect(run.stderr).toContain('version 10')
      // In text the refusal prints on stderr, though it names the versions it would apply.
      const text = await runCli(['migrate', '--target', db.target], db.env)
      expect({
        exit: text.exit,
        stdout: text.stdout,
        from: text.stderr.includes('from: 9\n'),
        wouldApply: text.stderr.includes('wouldApply: 10, 11, 12\n'),
      }).toEqual({ exit: 2, stdout: '', from: true, wouldApply: true })
    } finally {
      await db.close()
    }
  })

  it('without --yes, of a file that is not there yet, prints every version and creates nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'durablerun-cli-migrate-'))
    try {
      const file = join(dir, 'db.sqlite')
      const run = await runCli(['migrate', '--target', file, '--json'], {
        DURABLERUN_STORE_URL: `file:${file}`,
      })
      expect({ exit: run.exit, files: readdirSync(dir) }).toEqual({ exit: 2, files: [] })
      expect(JSON.parse(run.stdout)).toMatchObject({
        error: { kind: 'confirmation-required' },
        from: 0,
        wouldApply: Array.from({ length: CURRENT_SCHEMA_VERSION }, (_, index) => index + 1),
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('with a --target that is not its store opens nothing and changes nothing', async () => {
    const db = await openCliDb('libsql', 'migrate-target', 9)
    try {
      const before = await db.dump()
      const { opener, sent } = recordingOpener()
      const run = await runCli(
        ['migrate', '--yes', '--target', `${db.target}.other`, '--json'],
        db.env,
        opener,
      )
      expect(
        { exit: run.exit, sent: sent().length, dumpUnchanged: (await db.dump()) === before },
        'mutation-verdict:behavior:cli-migrate-needs-its-target',
      ).toEqual({ exit: 2, sent: 0, dumpUnchanged: true })
      expect(JSON.parse(run.stdout)).toMatchObject({ error: { kind: 'target-mismatch' } })
    } finally {
      await db.close()
    }
  })

  it('refuses a write to a URL that names no host, whatever --target says, and opens nothing', async () => {
    const { opener, sent } = recordingOpener()
    const run = await runCli(
      ['migrate', '--yes', '--target', '', '--json'],
      // file: with no path is the database SQLite keeps private to one connection. It has no
      // name a --target could equal.
      { DURABLERUN_STORE_URL: 'file:' },
      opener,
    )
    expect(
      { exit: run.exit, sent: sent().length },
      'mutation-verdict:behavior:cli-write-refuses-an-empty-target',
    ).toEqual({ exit: 2, sent: 0 })
    expect(JSON.parse(run.stdout)).toMatchObject({ error: { kind: 'target-mismatch' } })
  })

  it("takes --reveal, and prints the store's own message with it and never without", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'durablerun-cli-migrate-'))
    try {
      // A file that is no database: the client opens it, and the first batch is refused.
      const file = join(dir, 'db.sqlite')
      writeFileSync(file, 'these lines are not a database\n'.repeat(64))
      const env = { DURABLERUN_STORE_URL: `file:${file}` }
      const argv = ['migrate', '--yes', '--target', file, '--json']
      const hidden = await runCli(argv, env)
      const revealed = await runCli([...argv, '--reveal'], env)
      const error = (stdout: string): Record<string, unknown> => JSON.parse(stdout).error
      expect(error(hidden.stdout)).not.toHaveProperty('message')
      // With the flag the command ends as it did without it, and says what the store said.
      expect({
        exit: revealed.exit,
        kind: error(revealed.stdout).kind,
        says: String(error(revealed.stdout).message).includes('file is not a database'),
      }).toEqual({ exit: hidden.exit, kind: error(hidden.stdout).kind, says: true })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('that fails partway says which versions it applied and the version now recorded', async () => {
    const db = await openCliDb('libsql', 'migrate-partway', 5)
    try {
      const run = await runCli(
        ['migrate', '--yes', '--target', db.target, '--json'],
        db.env,
        openerWrapping((real) =>
          faulting(
            real,
            { label: `migrate:v${CURRENT_SCHEMA_VERSION}`, occurrence: 1 },
            'crash-before',
          ),
        ),
      )
      expect(run.exit).toBe(6)
      const versions = Array.from({ length: CURRENT_SCHEMA_VERSION - 6 }, (_, index) => index + 6)
      expect(JSON.parse(run.stdout)).toMatchObject({
        from: 5,
        to: CURRENT_SCHEMA_VERSION - 1,
        applied: versions,
        error: { kind: 'store-unavailable' },
      })
    } finally {
      await db.close()
    }
  })

  it('refuses a database over a stored NULL payload with exit 7, and leaves version 9', async () => {
    const db = await openCliDb('libsql', 'migrate-null', 9)
    try {
      await db.raw.batch('fixture:null-payload', [
        {
          sql: 'INSERT INTO events (queue, event_name, payload) VALUES (?, ?, NULL)',
          args: ['q', 'e'],
        },
      ])
      const run = await runCli(['migrate', '--yes', '--target', db.target, '--json'], db.env)
      expect(run.exit).toBe(7)
      expect(JSON.parse(run.stdout)).toMatchObject({ error: { kind: 'permanent-store-error' } })
      expect(await db.admin.schemaVersion()).toBe(9)
      // The migration itself failed, so the command's own catch answers. It hides the store's
      // message, and prints it with --reveal.
      expect(JSON.parse(run.stdout).error).not.toHaveProperty('message')
      const revealed = await runCli(
        ['migrate', '--yes', '--target', db.target, '--json', '--reveal'],
        db.env,
      )
      expect({
        exit: revealed.exit,
        message: typeof JSON.parse(revealed.stdout).error.message,
      }).toEqual({ exit: 7, message: 'string' })
    } finally {
      await db.close()
    }
  })
})

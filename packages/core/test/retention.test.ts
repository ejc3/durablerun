import { describe, expect, it } from 'vitest'
import {
  EventName,
  MAX_DURATION_MS,
  MIN_RETENTION_SECONDS,
  PortRefusalError,
  type RetentionPolicy,
  childSpawnKey,
  treeBuilder as db,
  defineStatement,
  fenceValue,
  nowValue,
  spawningParent,
  sqlFragment,
  stampValue,
} from '../src/index.js'
import { RETENTION_METHODS } from '../src/port-strings.js'
import { addUnitPurge, retentionWindowsMs } from '../src/retention.js'
import { QUEUE_TABLES } from '../src/store-tables.js'
import { PURGE_BARRIER_CONDITIONS, TERMINAL_STATES } from '../src/types.js'
import {
  accepts,
  batch,
  capturingExecutor,
  followOn,
  refuses,
  statement,
  taskFollowOn,
  withCas,
} from './tree-fixtures.js'

const HOUR: RetentionPolicy = { completedSeconds: 3_600, cancelledSeconds: 3_600 }

describe('a retention policy', () => {
  it('names a window of at least an hour for completed and for cancelled tasks, and may name one for failed tasks', () => {
    expect(MIN_RETENTION_SECONDS).toBe(3_600)
    expect(retentionWindowsMs(HOUR)).toEqual({
      completed: 3_600_000,
      failed: null,
      cancelled: 3_600_000,
    })
    expect(retentionWindowsMs({ ...HOUR, failedSeconds: 7_200 })).toEqual({
      completed: 3_600_000,
      failed: 7_200_000,
      cancelled: 3_600_000,
    })
    // The longest window is the longest duration the engine takes.
    const longest = MAX_DURATION_MS / 1_000
    expect(retentionWindowsMs({ ...HOUR, completedSeconds: longest }).completed).toBe(
      MAX_DURATION_MS,
    )
  })

  it('is refused when a window is under an hour, is no whole number of seconds, or is missing', () => {
    const refused: Readonly<Record<string, unknown>> = {
      'a completed window one second under an hour': { ...HOUR, completedSeconds: 3_599 },
      'a cancelled window one second under an hour': { ...HOUR, cancelledSeconds: 3_599 },
      'a failed window one second under an hour': { ...HOUR, failedSeconds: 3_599 },
      'a failed window of nothing': { ...HOUR, failedSeconds: 0 },
      'a negative window': { ...HOUR, completedSeconds: -3_600 },
      'a window that is no whole number': { ...HOUR, completedSeconds: 3_600.5 },
      'a window that is not a number': { ...HOUR, completedSeconds: Number.NaN },
      'an endless window': { ...HOUR, cancelledSeconds: Number.POSITIVE_INFINITY },
      'a window past the longest duration': {
        ...HOUR,
        completedSeconds: MAX_DURATION_MS / 1_000 + 1,
      },
      'a window written as text': { ...HOUR, cancelledSeconds: '3600' },
      'a failed window that is null': { ...HOUR, failedSeconds: null },
      'no completed window': { cancelledSeconds: 3_600 },
      'no cancelled window': { completedSeconds: 3_600 },
      'no policy': null,
      'a policy that is no object': 3_600,
    }
    const accepted = Object.entries(refused).flatMap(([what, policy]) => {
      try {
        retentionWindowsMs(policy as RetentionPolicy)
        return [what]
      } catch (error) {
        return error instanceof PortRefusalError ? [] : [`${what}: ${String(error)}`]
      }
    })
    expect(accepted).toEqual([])
  })
})

describe('the task that spawned a task, read from its key', () => {
  it('is nobody for a task with no key or a key of its caller, and the parent a child key names', () => {
    expect(spawningParent(null)).toEqual({ known: true, taskId: null })
    expect(spawningParent('order-7')).toEqual({ known: true, taskId: null })
    expect(spawningParent(childSpawnKey('parent-1', 'site#1'))).toEqual({
      known: true,
      taskId: 'parent-1',
    })
    // A parent's id and a call site may each hold the delimiter.
    expect(spawningParent(childSpawnKey('a:b', 'c:d'))).toEqual({ known: true, taskId: 'a:b' })
  })

  it('is not known for a key in the reserved namespace that the builder could not have built', () => {
    for (const key of ['$spawn:', '$spawn:nonsense', '$spawn:9:short:site', '$spawn:1:']) {
      expect(spawningParent(key), key).toEqual({ known: false })
    }
  })
})

/** A compare-and-set that stamps a task and is no purge. */
const stampedTask = () =>
  db
    .updateTable('tasks')
    .set({ fence_stamp: stampValue, fence_at_ms: nowValue })
    .where('task_id', '=', 't1')

/** The rows of `table` that `key` ties to the run an ordinary compare-and-set stamped. */
const deleteUnder = (table: 'tasks' | 'runs' | 'checkpoints' | 'events' | 'waits') => {
  const fenced = (column: 'task_id' | 'run_id' | 'queue') =>
    db
      .selectFrom('runs as f')
      .select(`f.${column}`)
      .where('f.run_id', '=', 'r1')
      .where('f.fence_stamp', '=', fenceValue('win'))
  switch (table) {
    case 'tasks':
      return db.deleteFrom('tasks').where('task_id', 'in', fenced('task_id'))
    case 'checkpoints':
      return db.deleteFrom('checkpoints').where('task_id', 'in', fenced('task_id'))
    case 'runs':
      return db.deleteFrom('runs').where('fence_stamp', '=', fenceValue('win'))
    case 'events':
      return db.deleteFrom('events').where('queue', 'in', fenced('queue'))
    case 'waits':
      return db.deleteFrom('waits').where('run_id', 'in', fenced('run_id'))
  }
}

/** What a purge of one unit is given, for a batch built over the fixtures' dialect. */
const UNIT = {
  queue: 'q',
  taskId: 't1',
  idempotencyKey: 'order-7',
  windowsMs: retentionWindowsMs(HOUR),
  stampStored: sqlFragment("typeof(fence_at_ms) = 'integer'"),
}

describe("the rule that only a purge deletes a row of a task's unit", () => {
  const REFUSED = (table: string) =>
    new RegExp(
      `deletes from ${table}, and the stamp that gates it is not the purge of a task's unit`,
    )
  const deleteUnderAnotherStamp = (table: Parameters<typeof deleteUnder>[0]) => () =>
    withCas().followOnTree('gone', statement(deleteUnder(table)), { many: 'a test' })

  it('refuses a delete of tasks under the stamp of a compare-and-set that is no purge', () => {
    refuses(
      'mutation-verdict:construction:purge-alone-deletes-tasks',
      REFUSED('tasks'),
      deleteUnderAnotherStamp('tasks'),
    )
  })

  it('refuses a delete of runs under the stamp of a compare-and-set that is no purge', () => {
    refuses(
      'mutation-verdict:construction:purge-alone-deletes-runs',
      REFUSED('runs'),
      deleteUnderAnotherStamp('runs'),
    )
  })

  it('refuses a delete of checkpoints under the stamp of a compare-and-set that is no purge', () => {
    refuses(
      'mutation-verdict:construction:purge-alone-deletes-checkpoints',
      REFUSED('checkpoints'),
      deleteUnderAnotherStamp('checkpoints'),
    )
  })

  it('refuses a delete of events under the stamp of a compare-and-set that is no purge', () => {
    refuses(
      'mutation-verdict:construction:purge-alone-deletes-events',
      REFUSED('events'),
      deleteUnderAnotherStamp('events'),
    )
  })

  it('takes an update of a task under a stamp that is no purge, because the rule reads deletes', () => {
    accepts('mutation-verdict:construction:purge-rule-reads-deletes', () =>
      followOn(taskFollowOn()),
    )
  })

  it('takes a delete of waits under any stamp, as every batch that ends or parks a run sends one', () => {
    accepts(
      'mutation-verdict:construction:purge-rule-spares-other-tables',
      deleteUnderAnotherStamp('waits'),
    )
  })

  it('takes every delete of a unit under the stamp of the purge, in the order the batch sends them', async () => {
    const b = batch('purge-unit')
    accepts('mutation-verdict:construction:purge-rule-reads-the-gating-statement', () =>
      addUnitPurge(b, UNIT),
    )
    const { captured, executor } = capturingExecutor(1)
    await b.run(executor).catch(() => undefined)
    // Each statement by its verb and the table it writes, or by its verb alone for a read.
    const shape = ({ sql }: { sql: string }) => {
      const written = /^(update|delete from) "(\w+)"/.exec(sql)
      return written === null ? sql.slice(0, sql.indexOf(' ')) : `${written[1]} ${written[2]}`
    }
    expect(captured.map(shape)).toEqual([
      'update tasks',
      'select',
      'delete from checkpoints',
      'update runs',
      'delete from waits',
      'delete from runs',
      'delete from events',
      'delete from tasks',
    ])
  })

  it('sends the delete of the task row last, after every delete that finds its rows through it', async () => {
    const b = batch('purge-unit')
    addUnitPurge(b, UNIT)
    const { captured, executor } = capturingExecutor(1)
    await b.run(executor).catch(() => undefined)
    const deletes = captured.flatMap(({ sql }) => /^delete from "(\w+)"/.exec(sql)?.[1] ?? [])
    expect(deletes, 'mutation-verdict:behavior:purge-deletes-the-task-row-last').toEqual([
      'checkpoints',
      'waits',
      'runs',
      'events',
      'tasks',
    ])
  })

  it("builds the batch of a purge only under the lock of the unit's completion event", () => {
    // The delete of the completion event names the event from the lock the batch holds,
    // so a purge whose compare-and-set names no lock builds no batch.
    accepts('mutation-verdict:construction:purge-holds-the-lock-of-its-completion-event', () =>
      addUnitPurge(batch('purge-unit'), UNIT),
    )
  })

  it('builds no delete of a purge that skips a locked row', () => {
    // The statement grammar takes no locking modifier, so a delete whose keys are read
    // with SKIP LOCKED is refused when the batch is built (DESIGN.md §3.12).
    const b = batch('purge-unit')
    accepts('mutation-verdict:construction:purge-delete-skips-no-locked-row', () =>
      addUnitPurge(b, UNIT),
    )
  })

  it("refuses a delete of a unit's rows under a stamp of the purge's batch that is not the purge's own", () => {
    // The purge stamps the runs of its unit so that their waits can be found. That stamp
    // is a follow-on's, and nothing of the unit is deleted under it but the waits.
    const b = batch('purge-unit')
    addUnitPurge(b, UNIT)
    refuses(
      'mutation-verdict:construction:purge-rule-asks-for-the-purge',
      REFUSED('checkpoints'),
      () =>
        b.followOnTree(
          'more',
          statement(
            db
              .deleteFrom('checkpoints')
              .where(
                'task_id',
                'in',
                db
                  .selectFrom('runs as f')
                  .select('f.task_id')
                  .where('f.task_id', '=', 't1')
                  .where('f.fence_stamp', '=', fenceValue('runs')),
              ),
          ),
          { many: 'a test' },
        ),
    )
  })
})

describe('the builder of a purge', () => {
  it("builds no purge for a unit whose key is in the engine's namespace and names no parent", () => {
    for (const idempotencyKey of ['$spawn:', '$spawn:nonsense', '$spawn:9:short:site']) {
      expect(
        () => addUnitPurge(batch('purge-unit'), { ...UNIT, idempotencyKey }),
        'mutation-verdict:behavior:purge-builder-builds-nothing-for-a-key-that-names-no-parent',
      ).toThrow(/names no parent, so no purge is built/)
    }
    // A key of a caller's, a child's key and no key each name a parent or nobody.
    for (const idempotencyKey of ['order-7', childSpawnKey('parent-1', 'site#1'), null]) {
      expect(() => addUnitPurge(batch('purge-unit'), { ...UNIT, idempotencyKey })).not.toThrow()
    }
  })
})

describe("what core's entry exports of retention", () => {
  it('exports the factory of the port, and no builder of a purge, no maker of windows and no mark', async () => {
    const entry: Readonly<Record<string, unknown>> = await import('../src/index.js')
    // Everything the four modules of retention export, so that a name one of them gains
    // is asked too.
    const inside = {
      ...(await import('../src/statements/purge.js')),
      ...(await import('../src/retention.js')),
      ...(await import('../src/retention-walk.js')),
      ...(await import('../src/unit-purge.js')),
    }
    // A function or an object is asked by identity, so one the entry exports under another
    // name is found. A number or a string has no identity and is asked by its name.
    const exported = Object.entries(inside)
      .flatMap(([name, value]) =>
        Object.entries(entry)
          .filter(([as, held]) =>
            typeof value === 'function' || (typeof value === 'object' && value !== null)
              ? held === value
              : as === name,
          )
          .map(([as]) => (as === name ? name : `${as} (is ${name})`)),
      )
      .sort()
    // The walk and the size of its page are exported: the walk calls only the port.
    expect(exported, 'mutation-verdict:behavior:entry-exports-no-builder-of-a-purge').toEqual([
      'PURGE_WALK_PAGE',
      'createRetention',
      'purgeWalk',
    ])
  })
})

describe('a generated delete of an event', () => {
  const ofTheTask = {
    relation: 'tasks-to-events',
    fence: 'win',
    where: 'f.task_id = ?',
    whereArgs: ['t1'],
    rows: 'one',
  } as const

  it('is refused in a batch that holds no lock of an event', () => {
    expect(() =>
      batch().casTree('win', statement(stampedTask())).derived('event', ofTheTask),
    ).toThrow(/deletes an event, and the batch holds no completion event's lock/)
  })

  it("is refused in a batch that holds the lock of a caller's event", () => {
    const locked = defineStatement(
      'test',
      () => stampedTask(),
      () => ({ queue: 'q', eventName: EventName.fromPort('test', 'approval') }),
    )({})
    expect(() => batch().casTree('win', locked).derived('event', ofTheTask)).toThrow(
      /deletes an event, and the batch holds no completion event's lock/,
    )
  })
})

describe('the lists the retention port reads', () => {
  it('are frozen, each of them: a caller that imports one cannot empty it under the port', () => {
    // The port's read of the barrier answers a flag for each condition of the list, and a
    // caller asks whether every one holds. Over a list a caller emptied, nothing keeps a unit.
    expect(
      {
        PURGE_BARRIER_CONDITIONS: Object.isFrozen(PURGE_BARRIER_CONDITIONS),
        TERMINAL_STATES: Object.isFrozen(TERMINAL_STATES),
        RETENTION_METHODS: Object.isFrozen(RETENTION_METHODS),
        QUEUE_TABLES: Object.isFrozen(QUEUE_TABLES),
      },
      'mutation-verdict:behavior:purge-barrier-conditions-are-frozen',
    ).toEqual({
      PURGE_BARRIER_CONDITIONS: true,
      TERMINAL_STATES: true,
      RETENTION_METHODS: true,
      QUEUE_TABLES: true,
    })
  })
})

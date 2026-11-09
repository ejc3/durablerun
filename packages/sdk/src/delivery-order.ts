import {
  TaskMap,
  TaskPromise,
  taskMapDelete,
  taskMapGet,
  taskMapHas,
  taskMapSet,
} from './intrinsics.js'

/** How many numbers the queue keeps behind its head before it drops them. */
const COMPACT_AT = 1024

/**
 * The order in which a pass hands the results of durable calls to the task function
 * (DESIGN.md section 3.2). Two calls that are pending together can be answered in either
 * order, and the order decides which call the task makes next. A replay answers a memoized
 * call as soon as it is made, so it can answer the same two calls in the other order, and a
 * repeated name (`rec`, `rec#2`) then goes to the other flow. The order the first pass
 * answered them in is recorded, and a replay answers in that order.
 *
 * Each result that reaches the task has a sequence number. A result that a previous pass
 * recorded has the number that pass gave it; a result this pass produces takes the next
 * number. A result is handed over only when every lower number has been handed over, so the
 * numbers are a queue, and this class is that queue and nothing else. It holds no store
 * calls and no names.
 *
 * A result that was recorded is followed by a turn of the event loop before the next one is
 * handed over. What the task does with a result, up to its next durable call, is a chain of
 * promise turns, and a first pass gave every chain the time a store call takes before the next
 * result arrived. A replay that handed the next result over in the same turn would let a chain
 * that is one turn shorter make its call first.
 *
 * The first number of a pass is behind a turn of the event loop too, on every pass. A
 * memoized result that has no number (a call that no other call was pending beside) is
 * handed over as soon as its call is made, so the first turn of a pass holds those results
 * and the chains behind them, and each later turn holds one numbered result. A pass that
 * handed its first number over in the first turn would order the chain behind it against the
 * chains of the results with no number by their length, and the pass that stored what came
 * next, where a store call or the answer of a wake stood before that number, would not.
 */
export class DeliveryOrder {
  /** Every number, in ascending order, from some that were handed over to the first that was not. */
  #queue: number[] = []
  #head = 0
  /** Every number below this was handed over or given up, and the queue no longer holds it. */
  #floor = 0
  /** A number at or above the floor that was handed over or given up. */
  readonly #done = new TaskMap<number, true>()
  /** The call waiting for its number's turn. */
  readonly #waiting = new TaskMap<number, () => void>()
  /** Every call that waits, for `open`. */
  #resolvers: (() => void)[] = []
  /** How many calls wait for a number that is not their turn. */
  #waitingCount = 0
  #open = false
  /** A beat found the pass stuck, and every number nobody asks for is given up as it comes to the head. */
  #draining = false
  #idlers: (() => void)[] = []
  #endedBy: object | undefined
  #next: number
  /** The first number this pass gave: every number below it was recorded by an earlier pass. */
  readonly #firstLive: number
  /** A result was handed over and the event loop has not turned since. */
  #settling = false
  /** A real turn of the event loop, once the worker has said how (the clock's `yieldTurn`). */
  #turn: (() => Promise<void>) | undefined
  /** How many results have been handed over or given up: the stall watchdog's sign of life. */
  #progress = 0
  #beatProgress = 0
  /** The number of the answer of the wake this pass was handed, when it has one. */
  readonly #wakeAnswer: number | undefined
  /** Whether the result that waits alone is still beside no other call: set while one waits. */
  #alone: (() => boolean) | undefined

  /**
   * `recorded` holds the numbers of the results the store has, in ascending order, and
   * `highest` the highest number any order marker names, so a number is never used twice.
   * `wakeAnswer` is the number of the answer of the wake the pass was handed.
   */
  constructor(recorded: readonly number[], highest: number, wakeAnswer?: number) {
    this.#wakeAnswer = wakeAnswer
    for (let at = 0; at < recorded.length; at++) {
      const seq = recorded[at]
      if (seq !== undefined) this.#queue[this.#queue.length] = seq
    }
    this.#next = highest + 1
    this.#firstLive = highest + 1
  }

  /** The next number: for a result this pass produces, queued behind every result before it. */
  assign(): number {
    const seq = this.#next++
    this.#queue[this.#queue.length] = seq
    return seq
  }

  /** The next number, for a result that is never queued: a sleep, which ends the pass. */
  reserve(): number {
    return this.#next++
  }

  private advance(): void {
    while (this.#head < this.#queue.length) {
      const seq = this.#queue[this.#head]
      if (seq === undefined || !taskMapHas(this.#done, seq)) break
      taskMapDelete(this.#done, seq)
      this.#floor = seq + 1
      this.#head++
    }
    // A task that makes one call at a time queues every number and hands each over, so
    // what has been handed over is dropped, and the queue is as long as the calls pending.
    if (this.#head >= COMPACT_AT) {
      const rest: number[] = []
      for (let at = this.#head; at < this.#queue.length; at++) {
        const seq = this.#queue[at]
        if (seq !== undefined) rest[rest.length] = seq
      }
      this.#queue = rest
      this.#head = 0
    }
  }

  /** Whether `seq` has been handed over or given up. */
  private isDone(seq: number): boolean {
    return seq < this.#floor || taskMapHas(this.#done, seq)
  }

  /** Whether it is `seq`'s turn: every lower number is done, and the event loop has turned since the last. */
  private isTurn(seq: number): boolean {
    this.advance()
    return this.#queue[this.#head] === seq && !this.#settling
  }

  /**
   * Resolves when it is `seq`'s turn, and is undefined when it is already.
   *
   * `alone` comes with a result this pass produced, and says whether its call has been
   * beside no other call of the pass. The answer of the wake the pass was handed has a
   * number so that it is handed over after the results before it. A result that waits
   * alone has no call to be handed over after: no other call is pending, and none was made
   * while its own was. So when the answer's number is at the head with no call waiting
   * for it, and `alone` still says so, that number is given up and the result is handed
   * over: when the result comes to wait, or when the turn the order owes then has ended.
   * The await, when the task makes it later, is handed its answer then. Every other number
   * of an earlier pass still waits for a beat, and so does the answer's number behind a
   * result whose call was beside another: a call that is pending may lead to the await,
   * and the marker of that result says it came after the answer.
   */
  wait(seq: number, alone?: () => boolean): Promise<void> | undefined {
    if (this.#open || this.isDone(seq) || this.isTurn(seq)) return undefined
    this.#waitingCount++
    const waiting = new TaskPromise<void>((resolve) => {
      let woken = false
      const wake = () => {
        if (woken) return
        woken = true
        this.#waitingCount--
        if (this.#alone === alone) this.#alone = undefined
        resolve()
      }
      taskMapSet(this.#waiting, seq, wake)
      this.#resolvers[this.#resolvers.length] = wake
    })
    if (this.#wakeAnswer !== undefined && !this.isDone(this.#wakeAnswer) && alone?.() === true) {
      this.#alone = alone
      if (!this.#settling) this.wake()
    }
    return waiting
  }

  /**
   * `seq` is handed over. When it was recorded (`settle`), the next number's call waits for
   * a turn of the event loop first.
   */
  release(seq: number, settle: boolean): void {
    taskMapSet(this.#done, seq, true)
    this.#progress++
    if (settle && this.oweTurn()) return
    this.wake()
  }

  /** Hand nothing over until the event loop has turned once. False when this order takes no turn. */
  private oweTurn(): boolean {
    const turn = this.#turn
    if (turn === undefined) return false
    this.#settling = true
    void this.settleAfter(turn)
    return true
  }

  private async settleAfter(turn: () => Promise<void>): Promise<void> {
    await turn()
    this.#settling = false
    // Every call the last result led to has been made by now. A call that still waits is
    // behind a number nobody has asked for, and a beat judges it from here.
    this.#beatProgress = this.#progress
    this.wake()
    this.notifyIdle()
  }

  /**
   * How this order takes a real turn of the event loop, and the first one is owed from here:
   * the worker says it as it starts the task function, and no number is handed over before
   * the event loop has turned once. Without it a result is followed by no turn.
   */
  useTurn(turn: () => Promise<void>): void {
    this.#turn = turn
    this.oweTurn()
  }

  /** The turn the order takes between two results, when it takes one. */
  get turn(): (() => Promise<void>) | undefined {
    return this.#turn
  }

  /** The infrastructure error that ended the pass for the flows of its task, if one did. */
  get endedBy(): object | undefined {
    return this.#endedBy
  }

  /** The pass is over for its flows: `error` is the first that said so, and every call goes. */
  end(error: object): void {
    this.#endedBy ??= error
    this.open()
  }

  /**
   * Let every call go, now and from here on, in no order. The pass cannot go on, so what it
   * hands its task is followed by the error that ended it, at the task's next durable call.
   */
  open(): void {
    this.#open = true
    const resolvers = this.#resolvers
    this.#resolvers = []
    for (let at = 0; at < resolvers.length; at++) resolvers[at]?.()
    this.notifyIdle()
  }

  /**
   * `seq` will not be handed over: its call failed, or the task never makes it. The calls
   * behind it must not wait for it. That hands nothing over, so it is no sign of life.
   */
  abandon(seq: number): void {
    taskMapSet(this.#done, seq, true)
    this.wake()
  }

  private wake(): void {
    for (;;) {
      this.advance()
      if (this.#settling) return
      if (this.#waitingCount === 0) {
        this.#draining = false
        this.notifyIdle()
        return
      }
      const seq = this.#queue[this.#head]
      if (seq === undefined) return
      const resolve = taskMapGet(this.#waiting, seq)
      if (resolve !== undefined) {
        taskMapDelete(this.#waiting, seq)
        resolve()
        this.notifyIdle()
        return
      }
      // A number of an earlier pass that nobody has asked for is given up as it comes to
      // the head in two cases. It is the number of the answer of the wake this pass was
      // handed, and the result that waits is this pass's own with its call still beside no
      // other (`wait`). Or a beat has found the pass stuck: every such number goes from
      // then on, and not a beat after the one before.
      if (seq === this.#wakeAnswer && this.#alone?.() === true) {
        taskMapSet(this.#done, seq, true)
        continue
      }
      if (!this.#draining || seq >= this.#firstLive) return
      taskMapSet(this.#done, seq, true)
    }
  }

  /** Resolves when no result waits and no turn is owed: the state a rollback pass needs to read what its replay registered. */
  idle(): Promise<void> {
    return new TaskPromise<void>((resolve) => {
      this.#idlers[this.#idlers.length] = resolve
    })
  }

  private notifyIdle(): void {
    if (this.busy) return
    const idlers = this.#idlers
    this.#idlers = []
    for (let at = 0; at < idlers.length; at++) idlers[at]?.()
  }

  /** Whether a result an earlier pass recorded has yet to be handed over or given up. */
  get owesRecorded(): boolean {
    this.advance()
    const seq = this.#queue[this.#head]
    return seq !== undefined && seq < this.#firstLive
  }

  /** Whether a call waits for a number that is not its turn. */
  get stalled(): boolean {
    return this.#waitingCount > 0
  }

  /** How many numbers the queue holds: the calls pending, and some that were handed over and not yet dropped. */
  get size(): number {
    return this.#queue.length
  }

  /** Whether a result is waiting to be handed over, or one was handed over in this turn of the event loop. */
  get busy(): boolean {
    return this.#settling || this.stalled
  }

  /**
   * One beat of the pass's heartbeat. A pass that has a call waiting for a number nobody has
   * made the call for, and has handed over nothing since the turn that followed its last
   * recorded result, gives up on that number. An order that takes no turn judges by what it
   * has handed over since the last beat. A task function that is a function of its parameters
   * and its attempt makes every call a first pass recorded, so this fires for a task that is
   * not (a step named after something a first pass read from the clock) and for one that does
   * not repeat a call because its attempt differs (a step named after `ctx.attempt`), and it
   * lets the pass go on.
   */
  beat(): void {
    const stuck = this.stalled && this.#progress === this.#beatProgress
    this.#beatProgress = this.#progress
    if (!stuck) return
    this.#draining = true
    this.wake()
  }

  /**
   * Give up on the lowest number nobody is waiting for, and wake the call behind it. The
   * task never made the call that number was recorded for, and a pass that waited for it
   * would wait for ever. A number this pass gave is a call that is running, and it hands
   * its result over or fails, so it is never given up. Answers whether a number was given up.
   */
  giveUpOnHead(): boolean {
    this.advance()
    const seq = this.#queue[this.#head]
    if (seq === undefined || seq >= this.#firstLive || taskMapHas(this.#waiting, seq)) return false
    this.abandon(seq)
    return true
  }
}

const orders = new WeakMap<object, DeliveryOrder>()

/** Let the worker that runs a context reach the context's order without the context's interface holding it. */
export function bindOrder(owner: object, order: DeliveryOrder): void {
  orders.set(owner, order)
}

/** The error that ended the pass for the flows of `owner`'s task, or undefined. */
export function endedBy(owner: object): object | undefined {
  return orders.get(owner)?.endedBy
}

/**
 * The worker says how a real turn of the event loop is taken (the clock's `yieldTurn`), as
 * it starts the task function. The order of `owner` owes its first turn from this call.
 */
export function bindTurn(owner: object, turn: () => Promise<void>): void {
  orders.get(owner)?.useTurn(turn)
}

/** One beat of the heartbeat, for the order of `owner`, when it has one. */
export function beatOrder(owner: object): void {
  orders.get(owner)?.beat()
}

/** The pass cannot go on: no call waits for another, from here on. */
export function openOrder(owner: object): void {
  orders.get(owner)?.open()
}

/** Resolves when no result of `owner`'s replay waits for its turn, so what the replay registered is all it will. */
export async function replaySettled(owner: object): Promise<void> {
  const order = orders.get(owner)
  const turn = order?.turn
  if (order === undefined || turn === undefined) return
  for (;;) {
    // Held results are let go by a beat, a lease that ended, or a release: nothing to poll.
    while (order.busy) await order.idle()
    // What a released flow does before its next call takes a turn of the event loop.
    await turn()
    if (!order.busy) return
  }
}

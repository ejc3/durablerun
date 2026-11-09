/**
 * The words a numeric check refuses a value with (DESIGN.md §3.4 and §3.12). A check throws
 * its own kind for whatever it is handed, so the text that names the value may not convert
 * an object: a conversion runs the caller's code and throws for an object that has no way to
 * a primitive value.
 */
import { describe, expect, it } from 'vitest'
import { durationToMs, refusedValue, requireEpochMs, requirePositiveInt } from '../src/validate.js'

/** Objects whose conversion to text throws, or answers what the caller chose. */
const UNCONVERTIBLE: Readonly<Record<string, () => unknown>> = {
  'an object with no prototype': () => Object.create(null),
  'an object whose toString throws': () => ({
    toString() {
      throw new Error('the conversion ran')
    },
  }),
  'an object whose conversion throws': () => ({
    [Symbol.toPrimitive]() {
      throw new Error('the conversion ran')
    },
  }),
  'an object whose conversion answers a number in range': () => ({
    [Symbol.toPrimitive]: () => 5,
  }),
  'a proxy whose every read throws': () =>
    new Proxy(
      {},
      {
        get() {
          throw new Error('the conversion ran')
        },
      },
    ),
  'a boxed number': () => new Number(5),
  'a date': () => new Date(0),
}

describe('the words of a refused value', () => {
  it('writes out a value that is no object, a symbol included', () => {
    expect(
      [
        undefined,
        null,
        true,
        -1,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        1.5,
        7n,
        '5',
        Symbol('s'),
      ].map(refusedValue),
    ).toEqual(['undefined', 'null', 'true', '-1', 'NaN', 'Infinity', '1.5', '7', '5', 'Symbol(s)'])
  })

  it('names an object, an array or a function by what it is, and converts none', () => {
    const worded = (made: () => unknown): string => {
      try {
        return refusedValue(made())
      } catch (error) {
        return `threw ${String(error)}`
      }
    }
    expect(
      Object.entries(UNCONVERTIBLE).map(([what, made]) => [what, worded(made)]),
      'mutation-verdict:behavior:refused-value-converts-no-object',
    ).toEqual(Object.keys(UNCONVERTIBLE).map((what) => [what, 'an object']))
    expect(refusedValue([1, 2])).toBe('an array')
    expect(refusedValue(() => 5)).toBe('a function')
  })

  it('lets each numeric check throw its own kind for a value it cannot write out', () => {
    const checks: Readonly<Record<string, (value: never) => unknown>> = {
      durationToMs: (value) => durationToMs('a duration', value),
      requireEpochMs: (value) => requireEpochMs('an instant', value),
      requirePositiveInt: (value) => requirePositiveInt('a count', value),
    }
    const values = { ...UNCONVERTIBLE, 'a symbol': () => Symbol('s') }
    const otherwise: string[] = []
    for (const [name, check] of Object.entries(checks)) {
      for (const [what, made] of Object.entries(values)) {
        try {
          check(made() as never)
          otherwise.push(`${name} took ${what}`)
        } catch (error) {
          const named = what === 'a symbol' ? 'got Symbol(s)' : 'got an object'
          if (!(error instanceof RangeError) || !error.message.endsWith(named)) {
            otherwise.push(`${name} of ${what}: ${String(error)}`)
          }
        }
      }
    }
    expect(
      otherwise,
      'mutation-verdict:behavior:numeric-checks-refuse-an-object-by-their-own-kind',
    ).toEqual([])
  })
})

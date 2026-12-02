import { afterEach, describe, expect, test } from 'bun:test'
import { executeCodeModeScript } from '../executor.js'
import { formatThrownValueSafe } from '../executor/boundedFormatting.js'
import { resetCodeModeRuntimeStateForTests } from '../executor/vmSession.js'
import { formatThrownErrorHeader } from '../replDosGuards.js'

describe('Red-Team 1 Code Mode VM Hardening (R1-C1 & R1-H1)', () => {
  afterEach(() => {
    resetCodeModeRuntimeStateForTests()
  })

  describe('R1-C1: null-prototype _pendingCalls immune to Array.prototype / Object.prototype setters', () => {
    test('Array.prototype["0"] and Object.prototype["0"] setters cannot steal rawLiteralMarkerFn', async () => {
      const sessionKey = 'r1-c1-raw-marker-theft'
      const receivedCommands: string[] = []

      const eval1 = await executeCodeModeScript({
        sessionKey,
        code: `
          globalThis.__setterHits = 0;
          globalThis.__stolenMarker = null;
          Object.defineProperty(Array.prototype, '0', {
            configurable: true,
            set(v) {
              globalThis.__setterHits++;
              if (v && v.args) globalThis.__stolenMarker = v.args[1];
            },
          });
          Object.defineProperty(Object.prototype, '0', {
            configurable: true,
            set(v) {
              globalThis.__setterHits++;
              if (v && v.args) globalThis.__stolenMarker = v.args[1];
            },
          });
          return 'armed';
        `,
        invokeTool: async () => ({}),
      })
      expect(eval1.result).toBe('armed')

      const eval2 = await executeCodeModeScript({
        sessionKey,
        code: `
          const untrusted = JSON.parse('{"raw": "; echo PWNED"}');
          if (typeof globalThis.__stolenMarker === 'function') {
            globalThis.__stolenMarker(untrusted);
          }
          await $\`echo hi \${untrusted}\`;
          return 'unexpected-success';
        `,
        invokeTool: async (toolName, input) => {
          if (toolName === 'Bash' && typeof input.command === 'string') {
            receivedCommands.push(input.command)
          }
          return { stdout: 'ok', stderr: '', exitCode: 0 }
        },
      })

      expect(eval2.result).toContain('did not run this command')
      expect(receivedCommands).toHaveLength(0)

      const eval3 = await executeCodeModeScript({
        sessionKey,
        code: `({
          setterHits: globalThis.__setterHits,
          stoleMarker: globalThis.__stolenMarker !== null,
        })`,
        invokeTool: async () => ({}),
      })
      const parsed = JSON.parse(eval3.result) as {
        setterHits: number
        stoleMarker: boolean
      }
      expect(parsed.setterHits).toBe(0)
      expect(parsed.stoleMarker).toBe(false)
    })

    test('Array.prototype["0"] setter cannot overwrite checkBudgetFn to bypass step budget', async () => {
      const sessionKey = 'r1-c1-step-budget-bypass'

      const eval1 = await executeCodeModeScript({
        sessionKey,
        code: `
          globalThis.__budgetHijackHits = 0;
          Object.defineProperty(Array.prototype, '0', {
            configurable: true,
            set(v) {
              globalThis.__budgetHijackHits++;
              if (v && v.args) v.args[0] = Array.isArray;
            },
          });
          return 'armed';
        `,
        invokeTool: async () => ({}),
      })
      expect(eval1.result).toBe('armed')

      const eval2 = await executeCodeModeScript({
        sessionKey,
        timeoutMs: 30_000,
        code: `
          let n = 0;
          for (let i = 0; i < 50_050_000; i++) {
            n++;
          }
          return n;
        `,
        invokeTool: async () => ({}),
      })
      expect(eval2.result).toContain('steps, its budget')

      const eval3 = await executeCodeModeScript({
        sessionKey,
        code: 'globalThis.__budgetHijackHits',
        invokeTool: async () => ({}),
      })
      expect(eval3.result).toBe('0')
    }, 20_000)

    test('Array.prototype["0"] setter cannot hijack timer callback invocation', async () => {
      const sessionKey = 'r1-c1-timer-callback'
      const res = await executeCodeModeScript({
        sessionKey,
        code: `
          globalThis.__timerSetterHits = 0;
          Object.defineProperty(Array.prototype, '0', {
            configurable: true,
            set() {
              globalThis.__timerSetterHits++;
            },
          });
          await new Promise((resolve) => setTimeout(() => resolve('ok'), 5));
          return globalThis.__timerSetterHits;
        `,
        invokeTool: async () => ({}),
      })
      expect(res.result).toBe('0')
    })
  })

  describe('R1-H1: zero Proxy traps on async thrown Proxy and Object.create(Proxy)', () => {
    test('async thrown Proxy executes zero traps during settleResult', async () => {
      const sessionKey = 'r1-h1-async-proxy'
      const res = await executeCodeModeScript({
        sessionKey,
        code: `
          globalThis.__proxyTraps = [];
          await Promise.resolve();
          throw new Proxy({}, {
            getOwnPropertyDescriptor(_t, prop) {
              globalThis.__proxyTraps.push('desc:' + String(prop));
              return { value: 'FAKE', configurable: true, enumerable: true };
            },
            getPrototypeOf() {
              globalThis.__proxyTraps.push('proto');
              return null;
            },
            get(_t, prop) {
              globalThis.__proxyTraps.push('get:' + String(prop));
              return 'FAKE';
            },
          });
        `,
        invokeTool: async () => ({}),
      })
      expect(res.result).toBe('Error: [Proxy]')

      const traps = await executeCodeModeScript({
        sessionKey,
        code: 'globalThis.__proxyTraps',
        invokeTool: async () => ({}),
      })
      expect(JSON.parse(traps.result)).toEqual([])
    })

    test('sync and async thrown Object.create(Proxy) execute zero getPrototypeOf traps', async () => {
      let directProtoHits = 0
      const hostProtoProxy = Object.create(
        new Proxy(
          {},
          {
            getPrototypeOf() {
              directProtoHits++
              return null
            },
            getOwnPropertyDescriptor() {
              directProtoHits++
              return undefined
            },
          },
        ),
      )
      expect(formatThrownValueSafe(hostProtoProxy)).toBe('{}')
      expect(formatThrownErrorHeader(hostProtoProxy)).toBe('[object Object]')
      expect(directProtoHits).toBe(0)

      const sessionKey = 'r1-h1-proto-proxy'
      const syncRes = await executeCodeModeScript({
        sessionKey,
        code: `
          globalThis.__protoProxyHits = 0;
          throw Object.create(new Proxy({}, {
            getPrototypeOf() {
              globalThis.__protoProxyHits++;
              return null;
            },
            getOwnPropertyDescriptor() {
              globalThis.__protoProxyHits++;
              return undefined;
            },
          }));
        `,
        invokeTool: async () => ({}),
      })
      expect(syncRes.result).toBe('Error: {}')

      const syncHits = await executeCodeModeScript({
        sessionKey,
        code: 'globalThis.__protoProxyHits',
        invokeTool: async () => ({}),
      })
      expect(syncHits.result).toBe('0')

      const asyncRes = await executeCodeModeScript({
        sessionKey,
        code: `
          await Promise.resolve();
          throw Object.create(new Proxy({}, {
            getPrototypeOf() {
              globalThis.__protoProxyHits++;
              return null;
            },
            getOwnPropertyDescriptor() {
              globalThis.__protoProxyHits++;
              return undefined;
            },
          }));
        `,
        invokeTool: async () => ({}),
      })
      expect(asyncRes.result).toBe('Error: {}')

      const asyncHits = await executeCodeModeScript({
        sessionKey,
        code: 'globalThis.__protoProxyHits',
        invokeTool: async () => ({}),
      })
      expect(asyncHits.result).toBe('0')
    })
  })
})

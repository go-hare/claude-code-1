import { afterEach, describe, expect, test } from 'bun:test'
import * as vm from 'node:vm'
import { REPL_MEMORY_LIMIT_ERROR } from '../constants.js'
import {
  clearCodeModeVmSession,
  executeCodeModeScript,
  resetCodeModeRuntimeStateForTests,
} from '../executor.js'
import {
  formatArgsBounded,
  formatValueBounded,
  formatValueForOutput,
} from '../executor/boundedFormatting.js'
import {
  chargeCodeModeStep,
  makeTurnState,
  startCodeModeTurn,
} from '../executor/vmSession.js'
import { createReplMemoryGuard } from '../replDosGuards.js'

afterEach(() => {
  resetCodeModeRuntimeStateForTests()
  clearCodeModeVmSession()
})

describe('C1 + S9a: Code Mode VM Error.prepareStackTrace lockdown, isOverMemory, boundedFormatting Proxy/getter safety, and timer guards', () => {
  test('C1: 6-line Error.prepareStackTrace exploit and variants cannot escape VM to host process/Function', async () => {
    // Classic 6-line Bun/JSC & V8 CallSite escape payload
    const classicExploit = `
      let escaped = null;
      try {
        Error.prepareStackTrace = (err, sites) => {
          escaped = sites.constructor.constructor('return process.pid')();
          return 'hijacked';
        };
      } catch (e) {}
      const s = new Error('boom').stack;
      return { escaped, hasStack: typeof s === 'string', desc: Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace') };
    `
    const res = await executeCodeModeScript({
      code: classicExploit,
      invokeTool: async () => ({}),
      timeoutMs: 2000,
    })
    expect(res.result).not.toContain(String(process.pid))
    expect(res.result).not.toContain('hijacked')
    const parsed = JSON.parse(res.result) as {
      escaped: unknown
      hasStack: boolean
      desc: {
        value?: unknown
        writable: boolean
        configurable: boolean
      }
    }
    expect(parsed.escaped).toBeNull()
    expect(parsed.hasStack).toBe(true)
    expect(parsed.desc.writable).toBe(false)
    expect(parsed.desc.configurable).toBe(false)

    // Subclass, Object.defineProperty, Function.prototype, and Error.captureStackTrace bypass probes
    const variantProbe = `
      const results = {};
      for (const [name, Ctor] of [
        ['Error', Error],
        ['TypeError', TypeError],
        ['RangeError', RangeError],
        ['ReferenceError', ReferenceError],
        ['SyntaxError', SyntaxError],
      ]) {
        let defined = false;
        try {
          Object.defineProperty(Ctor, 'prepareStackTrace', { value: () => 'pwn' });
          defined = true;
        } catch {}
        results[name + '_redefined'] = defined;
      }

      let protoHit = false;
      try {
        Function.prototype.prepareStackTrace = (e, sites) => {
          protoHit = true;
          return sites.constructor.constructor('return process.pid')();
        };
      } catch {}
      const s1 = new Error('probe1').stack;
      results.protoHit = protoHit;
      results.s1String = typeof s1 === 'string';

      let subHit = false;
      class CustomErr extends Error {}
      try {
        Object.defineProperty(CustomErr, 'prepareStackTrace', {
          value: (e, sites) => {
            subHit = true;
            return sites.constructor.constructor('return process.pid')();
          },
        });
      } catch {}
      const s2 = new CustomErr('probe2').stack;
      results.subHit = subHit;
      results.s2String = typeof s2 === 'string';

      const capTarget = {};
      if (typeof Error.captureStackTrace === 'function') {
        Error.captureStackTrace(capTarget);
        results.captureIsVmFn = Error.captureStackTrace.constructor === Function;
        results.captureStackIsString = typeof capTarget.stack === 'string';
      } else {
        results.captureIsVmFn = true;
        results.captureStackIsString = true;
      }
      return results;
    `
    const varRes = await executeCodeModeScript({
      code: variantProbe,
      invokeTool: async () => ({}),
      timeoutMs: 2000,
    })
    expect(varRes.result).not.toContain(String(process.pid))
    const varParsed = JSON.parse(varRes.result) as Record<string, unknown>
    expect(varParsed.Error_redefined).toBe(false)
    expect(varParsed.TypeError_redefined).toBe(false)
    expect(varParsed.RangeError_redefined).toBe(false)
    expect(varParsed.ReferenceError_redefined).toBe(false)
    expect(varParsed.SyntaxError_redefined).toBe(false)
    expect(varParsed.protoHit).toBe(false)
    expect(varParsed.subHit).toBe(false)
    expect(varParsed.s1String).toBe(true)
    expect(varParsed.s2String).toBe(true)
    expect(varParsed.captureIsVmFn).toBe(true)
    expect(varParsed.captureStackIsString).toBe(true)
  })

  test('S9a: isOverMemory stops runaway loops (even inside try/catch), blocks further tool calls, and createReplMemoryGuard tracks RSS growth', async () => {
    // Unit test createReplMemoryGuard with deterministic RSS reader
    let fakeRss = 100 * 1024 * 1024
    const guard = createReplMemoryGuard({
      maxMemoryDeltaBytes: 10 * 1024 * 1024,
      readRssBytes: () => fakeRss,
    })
    expect(guard(true)).toBe(false)
    fakeRss += 5 * 1024 * 1024
    expect(guard(false)).toBe(false)
    fakeRss += 6 * 1024 * 1024
    expect(guard(false)).toBe(true)

    // Unit test chargeCodeModeStep invokes isOverMemory with isFirstRead=true then false
    const turn = makeTurnState()
    startCodeModeTurn(turn, 5_000)
    const firstReadFlags: boolean[] = []
    chargeCodeModeStep(turn, isFirst => {
      firstReadFlags.push(isFirst)
      return false
    })
    chargeCodeModeStep(turn, isFirst => {
      firstReadFlags.push(isFirst)
      return false
    })
    expect(firstReadFlags[0]).toBe(true)
    expect(firstReadFlags.slice(1).every(f => f === false)).toBe(true)

    const overTurn = makeTurnState()
    startCodeModeTurn(overTurn, 5_000)
    expect(() => chargeCodeModeStep(overTurn, () => true)).toThrow(
      REPL_MEMORY_LIMIT_ERROR,
    )
    expect(overTurn.memoryStopped).toBe(true)
    expect(overTurn.memoryStops).toBe(1)

    // End-to-end executeCodeModeScript stops loop even when script tries to swallow RangeError
    let checks = 0
    let toolCalled = false
    const res = await executeCodeModeScript({
      code: `
        let caught = false;
        try {
          for (let i = 0; i < 10000; i++) {}
        } catch (e) {
          caught = true;
        }
        try {
          await Read({ file_path: 'a.txt' });
        } catch {}
        return caught ? 'SWALLOWED' : 'OK';
      `,
      invokeTool: async () => {
        toolCalled = true
        return { content: 'secret' }
      },
      isOverMemory: () => {
        checks++
        return checks >= 2
      },
      timeoutMs: 2000,
    })
    expect(res.result).toContain(REPL_MEMORY_LIMIT_ERROR)
    expect(res.result).not.toContain('SWALLOWED')
    expect(toolCalled).toBe(false)
  })

  test('S9a: boundedFormatting never invokes untrusted VM Proxy traps, getters, or poisoned Date/Function methods', async () => {
    const ctx = vm.createContext({ __proto__: null })
    const trapsFired: string[] = []
    ctx.__record = (name: string) => {
      trapsFired.push(name)
    }

    const untrustedObj = vm.runInContext(
      `(() => {
        const proxyObj = new Proxy({ a: 1 }, {
          get() { __record('proxy.get'); throw new Error('proxy-trap'); },
          ownKeys() { __record('proxy.ownKeys'); throw new Error('proxy-trap'); },
          getOwnPropertyDescriptor() { __record('proxy.gopd'); throw new Error('proxy-trap'); },
          getPrototypeOf() { __record('proxy.gpo'); throw new Error('proxy-trap'); },
        });
        const proxyArr = new Proxy([1, 2], {
          get() { __record('proxyArr.get'); throw new Error('proxy-trap'); },
        });
        const proxyFn = new Proxy(function f() {}, {
          get() { __record('proxyFn.get'); throw new Error('proxy-trap'); },
        });
        const getterObj = {};
        Object.defineProperty(getterObj, 'evil', {
          enumerable: true,
          get() { __record('obj.getter'); while (true) {} },
        });
        Object.defineProperty(getterObj, Symbol.toStringTag, {
          get() { __record('obj.toStringTag'); throw new Error('tag-trap'); },
        });
        const getterArr = [1];
        Object.defineProperty(getterArr, 1, {
          enumerable: true,
          get() { __record('arr.getter'); while (true) {} },
        });
        const poisonedDate = new Date(1700000000000);
        poisonedDate.getTime = () => { __record('date.getTime'); throw new Error('date-trap'); };
        const poisonedFn = function safeName() {};
        poisonedFn.toString = () => { __record('fn.toString'); while (true) {} };
        return {
          proxyObj,
          proxyArr,
          proxyFn,
          getterObj,
          getterArr,
          poisonedDate,
          poisonedFn,
        };
      })()`,
      ctx,
    ) as Record<string, unknown>

    expect(formatValueBounded(untrustedObj.proxyObj, 1024).text).toBe(
      '"[Proxy]"',
    )
    expect(formatValueBounded(untrustedObj.proxyArr, 1024).text).toBe(
      '"[Proxy]"',
    )
    expect(formatValueBounded(untrustedObj.proxyFn, 1024).text).toBe(
      '[Proxy Function]',
    )
    expect(formatValueBounded(untrustedObj.getterObj, 1024).text).toContain(
      '"[Getter]"',
    )
    expect(formatValueBounded(untrustedObj.getterArr, 1024).text).toContain(
      '"[Getter]"',
    )
    expect(formatValueBounded(untrustedObj.poisonedDate, 1024).text).toBe(
      JSON.stringify(new Date(1700000000000).toISOString()),
    )
    expect(formatValueForOutput(untrustedObj.poisonedFn)).toContain('safeName')
    expect(
      formatArgsBounded([untrustedObj.proxyObj, untrustedObj.getterObj], 1024)
        .text,
    ).toContain('"[Proxy]"')
    expect(trapsFired).toEqual([])

    // Also verify console.log and script return inside executeCodeModeScript trigger zero traps
    const scriptRes = await executeCodeModeScript({
      code: `
        let trapCount = 0;
        const p = new Proxy({}, {
          get() { trapCount++; while (true) {} },
          ownKeys() { trapCount++; while (true) {} },
        });
        const g = { get boom() { trapCount++; while (true) {} }, ok: 42 };
        console.log(p, g);
        return { trapCount, g, p };
      `,
      invokeTool: async () => ({}),
      timeoutMs: 2000,
    })
    expect(scriptRes.result).toContain('"trapCount": 0')
    expect(scriptRes.result).toContain('"ok": 42')
    expect(scriptRes.result).toContain('"[Proxy]"')
    expect(scriptRes.result).toContain('"[Getter]"')
  })

  test('S9a: timer callbacks refuse to invoke cb when aborted or over memory', async () => {
    const controller = new AbortController()
    let toolCallsFromTimer = 0
    const abortRes = await executeCodeModeScript({
      code: `
        let ran = 0;
        setInterval(() => {
          ran++;
          void Read({ file_path: 'x.txt' });
        }, 15);
        await new Promise(() => {});
      `,
      signal: controller.signal,
      invokeTool: async () => {
        toolCallsFromTimer++
        return {}
      },
      timeoutMs: 150,
    })
    expect(abortRes.result).toContain('timed out')

    // Now test explicit abort before timer fires
    const ac = new AbortController()
    let firedAfterAbort = false
    setTimeout(() => ac.abort(new Error('cancelled-by-user')), 25)
    const res2 = await executeCodeModeScript({
      code: `
        setTimeout(() => {
          void Read({ file_path: 'should-not-run.txt' });
        }, 60);
        await new Promise(() => {});
      `,
      signal: ac.signal,
      invokeTool: async () => {
        firedAfterAbort = true
        return {}
      },
      timeoutMs: 2000,
    })
    await new Promise(r => setTimeout(r, 90))
    expect(res2.result).toContain('cancelled-by-user')
    expect(firedAfterAbort).toBe(false)

    // Test timer callback refused when isOverMemory returns true
    let overMemory = false
    let timerRanAfterOom = false
    const oomTimerRes = await executeCodeModeScript({
      code: `
        setTimeout(() => {
          void Read({ file_path: 'oom.txt' });
        }, 30);
        await new Promise(r => setTimeout(r, 80));
        return 'finished';
      `,
      invokeTool: async () => {
        timerRanAfterOom = true
        return {}
      },
      isOverMemory: () => overMemory,
      timeoutMs: 2000,
    })
    expect(oomTimerRes.result).toBe('finished')
    // Trigger overMemory before timer fires
    overMemory = true
    timerRanAfterOom = false
    const oomTimerRes2 = await executeCodeModeScript({
      code: `
        setTimeout(() => {
          void Read({ file_path: 'oom2.txt' });
        }, 20);
        await new Promise(r => setTimeout(r, 70));
        return 'should-stop';
      `,
      invokeTool: async () => {
        timerRanAfterOom = true
        return {}
      },
      isOverMemory: () => overMemory,
      timeoutMs: 2000,
    })
    await new Promise(r => setTimeout(r, 50))
    expect(timerRanAfterOom).toBe(false)
    expect(oomTimerRes2.result).toContain(REPL_MEMORY_LIMIT_ERROR)
    void toolCallsFromTimer
  })
})

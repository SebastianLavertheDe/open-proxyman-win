/**
 * IPC contract consistency tests (static, AST-based).
 *
 * Three-party contract with no runtime guard rails:
 *   renderer --window.proxy--> src/preload/index.ts (ipcRenderer.invoke + push whitelist)
 *                            --> src/main/* (ipcMain.handle + webContents.send)
 *                            --> src/engine/index.ts (utilityProcess command switch)
 *
 * This suite parses the TypeScript sources with ts.createSourceFile (no regex)
 * and asserts the three sides agree. When it fails the message shows exactly
 * which side gained/lost which channel and where it is declared, so the fix is
 * usually a one-line spelling/registration change.
 *
 * Extraction notes / known static-analysis limits:
 *  - Channels that come from variables are resolved to literals by a tiny
 *    env-propagating visitor. It understands `const X = 'lit'`,
 *    `const X = ['a','b']` and `for (const X of ['a','b'])` scopes, plus
 *    template literals like `engine:${kind}` (the annotation-handler loop in
 *    src/main/index.ts registerIpc()).
 *  - Push channels are traced through the two known "send wrapper" forms:
 *    forwardToRenderer(...) in src/main/index.ts (verified below to contain a
 *    win.webContents.send call) and this.events(...) in src/main/engine-host.ts
 *    (the EngineEventListener callback wired to forwardToRenderer in
 *    src/main/index.ts app.whenReady -> new EngineHost(forwardToRenderer, ...)).
 *    If those wrappers are renamed the meta-assertions below will fail first.
 *
 * Reply payloads are no longer guessed: engine-host.request() resolves each
 * reply through the ENGINE_RESULT_KEY table (src/shared/protocol.ts), and the
 * "ENGINE_RESULT_KEY table vs engine request/reply commands" test below pins
 * every requestId-replying engine command to its declared result field.
 * Unifying the reply envelope (single `payload` field typed via
 * EngineCommandMap) remains follow-up work.
 */
import { describe, it, expect } from 'vitest'
import * as ts from 'typescript'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

/* ------------------------------------------------------------------ */
/* Extraction helpers                                                  */
/* ------------------------------------------------------------------ */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SRC = path.join(ROOT, 'src')

function parse(relFile: string): ts.SourceFile {
  const full = path.join(SRC, relFile)
  return ts.createSourceFile(full, fs.readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true)
}

interface CallSite {
  /** text of the call's callee expression, e.g. "ipcMain.handle", "deps.engine.request" */
  callee: string
  file: string
  line: number
  args: ts.Expression[]
  /** args[0] resolved to string literals with the env at visit time (loop vars, consts) */
  arg0ChannelValues: string[]
  /** the `type:` property of an object-literal args[0], resolved at visit time */
  arg0TypeValues: string[]
}

type Env = Map<string, string[]>

function resolveStringLike(node: ts.Expression, env: Env): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text]
  if (ts.isTemplateExpression(node)) {
    let parts: string[][] = [[node.head.text]]
    for (const span of node.templateSpans) {
      const values = resolveStringLike(span.expression, env)
      parts = parts.flatMap((prefix) => values.map((v) => [...prefix, v, span.literal.text]))
    }
    return parts.map((p) => p.join(''))
  }
  if (ts.isIdentifier(node)) return env.get(node.text) ?? []
  return []
}

/** Object literal `{ type: 'x', ... }` -> the literal(s) bound to `type`. */
function typeValuesFromObjectArg(arg: ts.Expression | undefined, env: Env): string[] {
  if (arg && ts.isObjectLiteralExpression(arg)) {
    for (const prop of arg.properties) {
      if (ts.isPropertyAssignment(prop) && prop.name.getText() === 'type') {
        return resolveStringLike(prop.initializer, env)
      }
    }
  }
  return []
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart()).line + 1
}

/**
 * Walk a source file recording every CallExpression (with an env that knows
 * literal-valued consts and for-of loop variables) and the final env (for
 * whitelist-array lookups).
 */
function scanCalls(sf: ts.SourceFile): { calls: CallSite[]; env: Env } {
  const calls: CallSite[] = []
  const env: Env = new Map()

  const walk = (node: ts.Node, scope: Env): void => {
    // for (const X of ['a','b']) { ... } -> X is literal-valued inside the body
    // (the iterated array is ForOfStatement.expression, not decl.initializer)
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      const decl = node.initializer.declarations[0]
      if (decl && ts.isIdentifier(decl.name) && ts.isArrayLiteralExpression(node.expression)) {
        const values = node.expression.elements.flatMap((el) => resolveStringLike(el as ts.Expression, scope))
        const inner: Env = new Map(scope)
        inner.set(decl.name.text, values)
        walk(node.statement, inner)
        return
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
      if (ts.isStringLiteralLike(node.initializer)) {
        scope.set(node.name.text, [node.initializer.text])
      } else if (ts.isArrayLiteralExpression(node.initializer)) {
        scope.set(node.name.text, node.initializer.elements.flatMap((el) => resolveStringLike(el as ts.Expression, scope)))
      }
    }
    if (ts.isCallExpression(node)) {
      const args = node.arguments as ts.Expression[]
      calls.push({
        callee: node.expression.getText(),
        file: sf.fileName,
        line: lineOf(sf, node),
        args,
        arg0ChannelValues: args.length > 0 ? resolveStringLike(args[0], scope) : [],
        arg0TypeValues: typeValuesFromObjectArg(args[0], scope)
      })
    }
    ts.forEachChild(node, (child) => walk(child, scope))
  }

  walk(sf, env)
  return { calls, env }
}

/** channel -> "file:line" locations, for actionable failure messages */
function indexByChannel(entries: { channel: string; where: string }[]): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const { channel, where } of entries) {
    const list = map.get(channel) ?? []
    list.push(where)
    map.set(channel, list)
  }
  return map
}

function diffMessage(leftLabel: string, rightLabel: string, leftOnly: Map<string, string[]>, rightOnly: Map<string, string[]>): string {
  const lines: string[] = []
  if (leftOnly.size > 0) {
    lines.push(`${leftLabel} 存在但 ${rightLabel} 缺失（${leftLabel} 侧会静默失败/报 no handler）：`)
    for (const [ch, locs] of [...leftOnly].sort()) lines.push(`  - '${ch}'  @ ${locs.join(', ')}`)
  }
  if (rightOnly.size > 0) {
    lines.push(`${rightLabel} 存在但 ${leftLabel} 缺失（${rightLabel} 侧是死通道）：`)
    for (const [ch, locs] of [...rightOnly].sort()) lines.push(`  - '${ch}'  @ ${locs.join(', ')}`)
  }
  return lines.join('\n')
}

function symDiff(a: Set<string>, b: Set<string>): { aOnly: Set<string>; bOnly: Set<string> } {
  return {
    aOnly: new Set([...a].filter((x) => !b.has(x))),
    bOnly: new Set([...b].filter((x) => !a.has(x)))
  }
}

/* ------------------------------------------------------------------ */
/* Extract the three contract sides                                    */
/* ------------------------------------------------------------------ */

const listTsFiles = (dir: string, exts = ['.ts', '.tsx']): string[] => {
  const out: string[] = []
  const visit = (d: string): void => {
    for (const name of fs.readdirSync(d)) {
      const full = path.join(d, name)
      if (fs.statSync(full).isDirectory()) visit(full)
      else if (exts.some((e) => name.endsWith(e))) out.push(full)
    }
  }
  visit(dir)
  return out
}

const rel = (full: string): string => path.relative(SRC, full).replace(/\\/g, '/')

const mainFiles = listTsFiles(path.join(SRC, 'main'))
const rendererFiles = listTsFiles(path.join(SRC, 'renderer'))
const engineSf = parse('engine/index.ts')
const preloadSf = parse('preload/index.ts')
const protocolSf = parse('shared/protocol.ts')
const mainSfs = mainFiles.map((f) => ts.createSourceFile(f, fs.readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true))
const rendererSfs = rendererFiles.map((f) => ts.createSourceFile(f, fs.readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true))

// --- Leg A: preload invoke <-> main ipcMain.handle ------------------

const preloadInvokes = indexByChannel(
  scanCalls(preloadSf).calls
    .filter((c) => c.callee === 'ipcRenderer.invoke')
    .flatMap((c) => c.arg0ChannelValues.map((ch) => ({ channel: ch, where: `src/preload/index.ts:${c.line}` })))
)

const mainHandles = indexByChannel(
  mainSfs.flatMap((sf) =>
    scanCalls(sf).calls
      .filter((c) => c.callee === 'ipcMain.handle')
      .flatMap((c) => c.arg0ChannelValues.map((ch) => ({ channel: ch, where: `${rel(sf.fileName)}:${c.line}` })))
  )
)

// --- Leg B: push channels (main webContents.send) <-> preload whitelist <-> renderer listeners

// Wrapper meta-facts this suite relies on (see file header). Note the direct
// call is `win.webContents.send(...)` inside forwardToRenderer.
const isWebContentsSend = (callee: string): boolean => callee.endsWith('.send') && callee.includes('webContents')
const mainIndexSf = mainSfs.find((sf) => rel(sf.fileName) === 'main/index.ts')
const forwardToRendererContainsSend = mainIndexSf ? scanCalls(mainIndexSf).calls.some((c) => isWebContentsSend(c.callee)) : false

const mainPushSends = indexByChannel([
  ...mainSfs.flatMap((sf) =>
    scanCalls(sf).calls
      .filter((c) => isWebContentsSend(c.callee) || c.callee === 'forwardToRenderer')
      .flatMap((c) => c.arg0ChannelValues.map((ch) => ({ channel: ch, where: `${rel(sf.fileName)}:${c.line}` })))
  ),
  // engine-host.ts: `this.events('<channel>', ...)` is the EngineEventListener
  // callback, wired to forwardToRenderer (see header comment).
  ...mainSfs
    .filter((sf) => rel(sf.fileName) === 'main/engine-host.ts')
    .flatMap((sf) =>
      scanCalls(sf).calls
        .filter((c) => c.callee === 'this.events')
        .flatMap((c) => c.arg0ChannelValues.map((ch) => ({ channel: ch, where: `src/main/engine-host.ts:${c.line}` })))
    )
])

const { env: preloadEnv } = scanCalls(preloadSf)
const preloadWhitelist = new Set(preloadEnv.get('allowed') ?? [])
const whitelistLoc = (() => {
  const hit = scanCalls(preloadSf)
    .calls.filter((c) => c.callee === 'allowed.includes')
    .map((c) => `src/preload/index.ts:${c.line}`)
  return hit.length > 0 ? hit.join(', ') : 'src/preload/index.ts (api.on whitelist)'
})()

const rendererListeners = indexByChannel(
  rendererSfs.flatMap((sf) =>
    scanCalls(sf).calls
      .filter((c) => c.callee === 'api.on')
      .flatMap((c) => c.arg0ChannelValues.map((ch) => ({ channel: ch, where: `${rel(sf.fileName)}:${c.line}` })))
  )
)

// --- Leg C: main -> engine commands <-> engine command switch cases --

const mainEngineCommands = indexByChannel(
  mainSfs.flatMap((sf) =>
    scanCalls(sf).calls
      .filter(
        (c) =>
          // engine.send / engine.request / deps.engine.send / this.child.postMessage ...
          ((c.callee.endsWith('.send') || c.callee.endsWith('.request')) && c.callee.includes('engine')) ||
          c.callee.endsWith('.postMessage')
      )
      .flatMap((c) => c.arg0TypeValues.map((t) => ({ channel: t, where: `${rel(sf.fileName)}:${c.line}` })))
  )
)

const engineCases = new Set(
  (() => {
    const values: string[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isCaseClause(node)) values.push(...resolveStringLike(node.expression, new Map()))
      ts.forEachChild(node, visit)
    }
    visit(engineSf)
    return values
  })()
)

// --- Leg D (bonus): engine -> host reply/push types ------------------

const enginePostTypes = new Set(
  scanCalls(engineSf).calls.filter((c) => c.callee === 'post').flatMap((c) => c.arg0TypeValues)
)

const hostHandledTypes = new Set([
  // switch cases in handleEngineMessage
  ...(() => {
    const values: string[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isCaseClause(node)) values.push(...resolveStringLike(node.expression, new Map()))
      ts.forEachChild(node, visit)
    }
    for (const sf of mainSfs.filter((f) => rel(f.fileName) === 'main/engine-host.ts')) visit(sf)
    return values
  })(),
  // `msg?.type === 'ready'` style equality checks (spawn handshake in spawn())
  ...(() => {
    const values: string[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
        const l = node.left.getText()
        const r = node.right
        if (/type$/.test(l) && ts.isStringLiteralLike(r)) values.push(r.text)
        const l2 = node.right.getText()
        const r2 = node.left
        if (/type$/.test(l2) && ts.isStringLiteralLike(r2)) values.push(r2.text)
      }
      ts.forEachChild(node, visit)
    }
    for (const sf of mainSfs.filter((f) => rel(f.fileName) === 'main/engine-host.ts')) visit(sf)
    return values
  })()
])

// --- Leg E (codified): protocol.ts EngineCommandMap keys -------------

const engineCommandMapKeys = new Set(
  (() => {
    const keys: string[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isInterfaceDeclaration(node) && node.name.text === 'EngineCommandMap') {
        for (const member of node.members) if (ts.isPropertySignature(member) && member.name) keys.push(member.name.getText().replace(/^['"]|['"]$/g, ''))
      }
      ts.forEachChild(node, visit)
    }
    visit(protocolSf)
    return keys
  })()
)

// --- Leg F: ENGINE_RESULT_KEY table <-> engine request/reply replies ---

/** ENGINE_RESULT_KEY command -> declared reply payload field (parsed from protocol.ts). */
const resultKeyTable = new Map<string, string>(
  (() => {
    const entries: [string, string][] = []
    // strip `as const` / parens wrappers from the object literal initializer
    const unwrap = (e: ts.Expression): ts.Expression =>
      ts.isAsExpression(e) || ts.isParenthesizedExpression(e) ? unwrap(e.expression) : e
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'ENGINE_RESULT_KEY' && node.initializer) {
        const obj = unwrap(node.initializer)
        if (ts.isObjectLiteralExpression(obj)) {
          for (const prop of obj.properties) {
            if (ts.isPropertyAssignment(prop) && ts.isStringLiteralLike(prop.initializer)) {
              entries.push([prop.name.getText().replace(/^['"]|['"]$/g, ''), prop.initializer.text])
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(protocolSf)
    return entries
  })()
)

/** EngineResultPayloads interface keys (the typed payload table must stay in sync). */
const resultPayloadKeys = new Set(
  (() => {
    const keys: string[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isInterfaceDeclaration(node) && node.name.text === 'EngineResultPayloads') {
        for (const member of node.members) if (ts.isPropertySignature(member) && member.name) keys.push(member.name.getText().replace(/^['"]|['"]$/g, ''))
      }
      ts.forEachChild(node, visit)
    }
    visit(protocolSf)
    return keys
  })()
)

/**
 * Engine commands that answer a request(): engine case name -> the reply
 * literals it posts that carry a `requestId` property (each reply as a Set
 * of the literal's property names). compose's reply is posted from a .then
 * callback inside its case, which the subtree walk still finds.
 */
const engineReplyFields = (() => {
  const byCommand = new Map<string, Set<string>[]>()
  const visit = (node: ts.Node): void => {
    if (ts.isCaseClause(node)) {
      const command = resolveStringLike(node.expression, new Map())[0]
      const replies: Set<string>[] = []
      const walk = (n: ts.Node): void => {
        if (n !== node && ts.isCaseClause(n)) return // never steal nested case clauses
        if (ts.isCallExpression(n) && n.expression.getText() === 'post') {
          const arg0 = n.arguments[0] as ts.Expression | undefined
          if (arg0 && ts.isObjectLiteralExpression(arg0)) {
            let replyType: string | undefined
            let carriesRequestId = false
            const fields = new Set<string>()
            for (const prop of arg0.properties) {
              if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
                const name = prop.name.getText()
                fields.add(name)
                if (ts.isPropertyAssignment(prop) && name === 'type') replyType = resolveStringLike(prop.initializer, new Map())[0]
                if (name === 'requestId') carriesRequestId = true
              }
            }
            if (replyType !== undefined && carriesRequestId) replies.push(fields)
          }
        }
        ts.forEachChild(n, walk)
      }
      walk(node)
      if (command !== undefined && replies.length > 0) byCommand.set(command, replies)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(engineSf)
  return byCommand
})()

/* ------------------------------------------------------------------ */
/* Allowlists (documented divergences; every entry needs a reason)     */
/* ------------------------------------------------------------------ */

/**
 * engine/index.ts cases that main never sends. Reserved/legacy engine-only
 * entry points; they are reachable via handleMessage() but no call site exists
 * yet (tlsKeyLog actually arrives through the `settings` command).
 */
const RESERVED_ENGINE_COMMANDS: Record<string, string> = {
  tlsKeylog: 'reserved: TLS keylog toggle; currently delivered via the `settings` command (engine/index.ts case settings)',
  pacEnabled: 'reserved: PAC-mode toggle; no main-side sender yet (server.setPacEnabled only)'
}

/**
 * Channels main forwards to the renderer through forwardToRenderer but which
 * are intentionally NOT in the preload api.on whitelist (no renderer listener).
 */
const INTERNAL_PUSH_CHANNELS: Record<string, string> = {
  'engine:pacRequest': 'internal: main intercepts Chromium PAC resolution requests before the renderer broadcast',
  'engine-exit': 'internal: engine utilityProcess exit code; forwarded by EngineHost spawn() but no renderer consumer (src/main/engine-host.ts:46)'
}

/**
 * EngineCommandMap key normalization (strip the `engine:` prefix) vs engine
 * case types. protocol.ts EngineCommandMap is a spec/documentation interface
 * that predates the current wire format; both directions are allowlisted with
 * the historical reason. New keys must either match an engine case or be added
 * here with a reason.
 */
const COMMAND_MAP_ONLY: Record<string, string> = {
  composeExecute: 'spec name; the wire command is `compose` (IPC channel engine:compose)',
  exportHar: 'spec-only: HAR export is assembled main/renderer-side, no engine command',
  importHar: 'spec-only: no engine case, HAR import not wired',
  saveSession: 'spec-only: implemented as IPC channel session:save (main-side fs write), no engine command',
  openSession: 'spec-only: implemented as IPC channel session:open / chlz:open, no engine command'
}
const ENGINE_CASE_ONLY: Record<string, string> = {
  init: 'lifecycle handshake (EngineHost spawn + startEngineInternal), not part of the spec map',
  customCerts: 'custom-CA push, added after EngineCommandMap was written',
  systemProxy: 'system-proxy override state notification, main -> engine',
  accessControlPromptResponse: 'access-control prompt reply, renderer -> engine via IPC accessControl:respond',
  exportLogFlows: 'CLI-only command (proxyman-cli export_log), no spec-map entry',
  compose: 'wire name of spec `engine:composeExecute` (see COMMAND_MAP_ONLY.composeExecute)',
  tlsKeylog: 'reserved engine command, see RESERVED_ENGINE_COMMANDS.tlsKeylog',
  pacEnabled: 'reserved engine command, see RESERVED_ENGINE_COMMANDS.pacEnabled'
}

/* ------------------------------------------------------------------ */
/* Sanity: the extractor itself must never go quiet                    */
/* ------------------------------------------------------------------ */

describe('ipc contract extractor sanity', () => {
  it('parses all sides and finds a plausible number of channels', () => {
    expect(preloadInvokes.size, 'preload ipcRenderer.invoke channels extracted').toBeGreaterThanOrEqual(40)
    expect(mainHandles.size, 'main ipcMain.handle channels extracted').toBeGreaterThanOrEqual(40)
    expect(preloadWhitelist.size, 'preload push whitelist entries extracted').toBeGreaterThanOrEqual(5)
    expect(mainPushSends.size, 'main push send channels extracted').toBeGreaterThanOrEqual(5)
    expect(mainEngineCommands.size, 'main -> engine command types extracted').toBeGreaterThanOrEqual(15)
    expect(engineCases.size, 'engine command cases extracted').toBeGreaterThanOrEqual(15)
    expect(enginePostTypes.size, 'engine -> host message types extracted').toBeGreaterThanOrEqual(10)
    expect(engineCommandMapKeys.size, 'EngineCommandMap keys extracted').toBeGreaterThanOrEqual(15)
    expect(resultKeyTable.size, 'ENGINE_RESULT_KEY entries extracted').toBeGreaterThanOrEqual(4)
    expect(engineReplyFields.size, 'engine requestId-reply commands extracted').toBeGreaterThanOrEqual(3)
  })

  it('push-send tracing wrappers are still what this suite assumes', () => {
    expect(forwardToRendererContainsSend, 'forwardToRenderer() in src/main/index.ts must still call webContents.send — if it was renamed/removed, update the wrapper tracing in this suite').toBe(true)
    expect([...mainPushSends.keys()], 'this.events tracing must yield channels (EngineHost callback wired to forwardToRenderer)').toContain('engine:status')
  })
})

/* ------------------------------------------------------------------ */
/* Leg A: preload invoke <-> main ipcMain.handle                        */
/* ------------------------------------------------------------------ */

describe('invoke channels: preload <-> main handle', () => {
  it('every preload invoke has a registered ipcMain.handle and vice versa', () => {
    const { aOnly, bOnly } = symDiff(new Set(preloadInvokes.keys()), new Set(mainHandles.keys()))
    const msg = diffMessage('preload ipcRenderer.invoke', 'main ipcMain.handle', indexByChannel([...aOnly].map((c) => ({ channel: c, where: preloadInvokes.get(c)!.join(', ') }))), indexByChannel([...bOnly].map((c) => ({ channel: c, where: mainHandles.get(c)!.join(', ') }))))
    expect(msg, msg).toBe('')
  })
})

/* ------------------------------------------------------------------ */
/* Leg B: push channels whitelist <-> main sends <-> renderer listeners */
/* ------------------------------------------------------------------ */

describe('push channels: main send <-> preload whitelist <-> renderer listener', () => {
  it('every channel main sends is in the preload api.on whitelist (new push without whitelist = silent UI loss)', () => {
    const { aOnly } = symDiff(new Set(mainPushSends.keys()), preloadWhitelist)
    const unlisted = [...aOnly].filter((ch) => !(ch in INTERNAL_PUSH_CHANNELS))
    expect(unlisted, `main 通过 webContents.send 推送但 preload 白名单缺失的 channel:\n${unlisted.map((ch) => `  - '${ch}' @ ${mainPushSends.get(ch)!.join(', ')}\n    修复: 加入 src/preload/index.ts api.on 白名单数组`).join('\n')}`).toEqual([])
  })

  it('every whitelisted push channel is actually sent by main', () => {
    const { aOnly } = symDiff(preloadWhitelist, new Set(mainPushSends.keys()))
    expect([...aOnly].sort(), `白名单里存在 main 从不推送的 channel（死条目，@ ${whitelistLoc}）:\n${[...aOnly].map((ch) => `  - '${ch}'`).join('\n')}`).toEqual([])
  })

  it('internal push channels allowlist stays minimal (remove entries once fixed)', () => {
    const { aOnly } = symDiff(new Set(mainPushSends.keys()), preloadWhitelist)
    const usedInternal = [...aOnly].filter((ch) => ch in INTERNAL_PUSH_CHANNELS)
    expect(usedInternal.sort(), 'allowlist 中不再匹配任何实际差异的条目应删除').toEqual(Object.keys(INTERNAL_PUSH_CHANNELS).sort())
  })

  it('every renderer api.on channel is whitelisted (preload throws otherwise) and sent by main', () => {
    const notWhitelisted = [...rendererListeners.keys()].filter((ch) => !preloadWhitelist.has(ch))
    expect(notWhitelisted, `renderer 调用 api.on() 但 preload 白名单缺失（运行时抛 'channel not allowed'）:\n${notWhitelisted.map((ch) => `  - '${ch}' @ ${rendererListeners.get(ch)!.join(', ')}`).join('\n')}`).toEqual([])
    const neverSent = [...rendererListeners.keys()].filter((ch) => !mainPushSends.has(ch))
    expect(neverSent, `renderer 监听但 main 从不推送的 channel（静默收不到）:\n${neverSent.map((ch) => `  - '${ch}' @ ${rendererListeners.get(ch)!.join(', ')}`).join('\n')}`).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* Leg C: main -> engine commands <-> engine/index.ts cases             */
/* ------------------------------------------------------------------ */

describe('engine commands: main send <-> engine/index.ts switch cases', () => {
  it('every command type main sends has an engine case', () => {
    const missing = [...mainEngineCommands.keys()].filter((t) => !engineCases.has(t))
    expect(missing.sort(), `main 发送但 engine/index.ts 无对应 case（引擎会回 unknown engine command 警告）:\n${missing.map((t) => `  - '${t}' @ ${mainEngineCommands.get(t)!.join(', ')}`).join('\n')}`).toEqual([])
  })

  it('every engine case is either sent by main or explicitly reserved', () => {
    const unsent = [...engineCases].filter((t) => !mainEngineCommands.has(t))
    const unexplained = unsent.filter((t) => !(t in RESERVED_ENGINE_COMMANDS))
    expect(unexplained.sort(), `engine/index.ts 有 case 但 main 从不发送且未标记保留:\n${unexplained.map((t) => `  - '${t}'`).join('\n')}\n若属保留/内部命令, 加入 RESERVED_ENGINE_COMMANDS 并注明原因`).toEqual([])
    const staleReserved = Object.keys(RESERVED_ENGINE_COMMANDS).filter((t) => !unsent.includes(t))
    expect(staleReserved, 'RESERVED_ENGINE_COMMANDS 中已不再成立的条目应删除').toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* Leg D: engine -> host message types                                  */
/* ------------------------------------------------------------------ */

describe('engine -> host reply/push channels (engine post <-> engine-host handle)', () => {
  it('every type the engine posts is handled by engine-host.ts', () => {
    const missing = [...enginePostTypes].filter((t) => !hostHandledTypes.has(t))
    expect(missing.sort(), `engine postMessage 但 engine-host.ts 未处理的 type（消息被静默丢弃）:\n${missing.map((t) => `  - '${t}'`).join('\n')}`).toEqual([])
  })

  it('every host-handled type is actually posted by the engine', () => {
    const extra = [...hostHandledTypes].filter((t) => !enginePostTypes.has(t))
    expect(extra.sort(), `engine-host.ts 处理但 engine 从不 post 的 type（死分支）:\n${extra.map((t) => `  - '${t}'`).join('\n')}`).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* Leg E: protocol.ts EngineCommandMap (codified documentation drift)   */
/* ------------------------------------------------------------------ */

describe('EngineCommandMap keys vs engine cases (documentation contract)', () => {
  it('EngineCommandMap keys (engine: prefix stripped) match engine cases or the documented allowlist', () => {
    const normalized = new Set(engineCommandMapKeys)
    for (const k of engineCommandMapKeys) {
      if (k.startsWith('engine:')) normalized.delete(k), normalized.add(k.slice('engine:'.length))
    }
    const unexplained = [...normalized].filter((k) => !engineCases.has(k) && !(k in COMMAND_MAP_ONLY))
    expect(unexplained.sort(), `EngineCommandMap 新增键与 engine case 不对应:\n${unexplained.map((k) => `  - 'engine:${k}'`).join('\n')}\n加入 COMMAND_MAP_ONLY allowlist 并注明原因, 或对齐 wire 命令名`).toEqual([])
    const stale = Object.keys(COMMAND_MAP_ONLY).filter((k) => !normalized.has(k))
    expect(stale, 'COMMAND_MAP_ONLY 中已不存在的键应删除').toEqual([])
  })

  it('engine cases missing from EngineCommandMap stay documented', () => {
    const normalized = new Set(engineCommandMapKeys)
    for (const k of engineCommandMapKeys) {
      if (k.startsWith('engine:')) normalized.delete(k), normalized.add(k.slice('engine:'.length))
    }
    const missing = [...engineCases].filter((t) => !normalized.has(t) && !(t in ENGINE_CASE_ONLY))
    expect(missing.sort(), `engine case 在 EngineCommandMap 无对应键:\n${missing.map((t) => `  - '${t}'`).join('\n')}\n补 EngineCommandMap 键或加入 ENGINE_CASE_ONLY allowlist`).toEqual([])
    const stale = Object.keys(ENGINE_CASE_ONLY).filter((t) => engineCases.has(t) && normalized.has(t))
    expect(stale, 'ENGINE_CASE_ONLY 中已双侧对应的条目应删除').toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* Leg F: ENGINE_RESULT_KEY request/reply result-field contract         */
/* ------------------------------------------------------------------ */

describe('ENGINE_RESULT_KEY table vs engine request/reply commands (result-field contract)', () => {
  it('every engine command that posts a requestId reply declares its result field', () => {
    const missing = [...engineReplyFields.keys()].filter((cmd) => !resultKeyTable.has(cmd))
    expect(
      missing.sort(),
      `engine 用 requestId 回复但 ENGINE_RESULT_KEY 未登记的命令（engine-host 会 warn 一次并 resolve undefined）:\n${missing
        .map((cmd) => `  - '${cmd}'`)
        .join('\n')}\n修复: 在 src/shared/protocol.ts 的 ENGINE_RESULT_KEY 中声明该命令的回复字段`
    ).toEqual([])
  })

  it('every declared result field is actually a property of the reply the engine posts', () => {
    const wrong: string[] = []
    for (const [cmd, field] of resultKeyTable) {
      const replies = engineReplyFields.get(cmd)
      if (!replies?.some((fields) => fields.has(field))) wrong.push(`${cmd} -> ${field}`)
    }
    expect(
      wrong.sort(),
      `ENGINE_RESULT_KEY 声明的字段名与引擎实际 post 的回复属性不一致:\n${wrong.map((w) => `  - ${w}`).join('\n')}`
    ).toEqual([])
  })

  it('no stale ENGINE_RESULT_KEY entries (declared commands must still reply)', () => {
    const stale = [...resultKeyTable.keys()].filter((cmd) => !engineReplyFields.has(cmd))
    expect(
      stale.sort(),
      `ENGINE_RESULT_KEY 中已不再用 requestId 回复的命令（死条目）:\n${stale.map((cmd) => `  - '${cmd}'`).join('\n')}`
    ).toEqual([])
  })

  it('EngineResultPayloads keys stay in sync with ENGINE_RESULT_KEY', () => {
    expect([...resultPayloadKeys].sort(), 'EngineResultPayloads 键集合必须与 ENGINE_RESULT_KEY 完全一致').toEqual([...resultKeyTable.keys()].sort())
  })
})

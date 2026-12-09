import type { Command, Context, Session, Token } from 'koishi'
import { Argv, clone, h, Schema } from 'koishi'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'

export const name = 'pipe'

export const inject = ['koishi']

export const reusable = true

export interface Config {
  pipe: 'always' | 'valid' | 'non-greedy' | 'greedy' | 'none'
  separator: string
  skipNewline: boolean
  arguments: string
  echo: string
  whitelist: string[]
  options: Record<string, Record<string, unknown>>
}

export const Config: Schema<Config> = Schema.object({
  pipe: Schema.union([
    Schema.const('always'),
    Schema.const('valid'),
    Schema.const('non-greedy'),
    Schema.const('greedy'),
    Schema.const('none'),
  ]).default('valid'),
  separator: Schema.string().default('|'),
  skipNewline: Schema.boolean().default(false),
  arguments: Schema.string().default('--'),
  echo: Schema.string().default('echo'),
  whitelist: Schema.array(Schema.string()).default(['<br/>', '<message/>']),
  options: Schema.dict(Schema.dict(Schema.any())).default({}),
}).i18n({
  'en-US': enUS._config,
  'zh-CN': zhCN._config,
})

export function apply(ctx: Context, config: Config) {
  ctx.i18n.define('en-US', enUS)
  ctx.i18n.define('zh-CN', zhCN)

  async function resolveInterpolation(argv: Argv, session: Session) {
    const stack = []
    for (const token of argv.tokens || []) {
      for (const inter of token.inters) {
        const execution = await executeWithPipe(inter, session)
        const transformed = await session.transform(execution)
        stack.push(transformed.join(''))
      }
      for (const { pos } of token.inters.reverse()) {
        token.content = token.content.slice(0, pos)
          + stack.pop()
          + token.content.slice(pos)
      }
      token.inters = []
    }
  }

  type Matcher = (index: number, count: number) => boolean

  // 解析 `name@head` / `name@tail` 位置选择器，`!` 前缀取反（如 `name@!head`）。
  function parseTarget(key: string): { name: string, match?: Matcher } {
    const at = key.lastIndexOf('@')
    if (at < 0) return { name: key }
    const name = key.slice(0, at)
    let selector = key.slice(at + 1)
    const negate = selector.startsWith('!')
    if (negate) selector = selector.slice(1)
    let match: Matcher
    if (selector === 'head') {
      match = index => index === 0
    }
    else if (selector === 'tail') {
      match = (index, count) => index === count - 1
    }
    else {
      ctx.logger.warn(`Invalid selector "${selector}" in pipe options, expected "head" or "tail".`)
      return { name: key }
    }
    return { name, match: negate ? (index, count) => !match(index, count) : match }
  }

  const targets = Object.entries(config.options)
    .map(([key, value]) => ({ ...parseTarget(key), value }))

  // 执行管道中的一段指令，并按 config.options 注入选项。
  async function executeSegment(argv: Argv, session: Session, index: number, count: number) {
    const execution = clone(argv)
    execution.session = session
    const command = ctx.$commander.resolveCommand(execution)
    if (command) {
      const generic: Record<string, unknown> = {}
      const positional: Record<string, unknown> = {}
      for (const { name, match, value } of targets) {
        if (name !== command.name) continue
        if (match && !match(index, count)) continue
        Object.assign(match ? positional : generic, value)
      }
      // 作为默认值，显式传入的选项优先
      execution.options ??= {}
      for (const [key, value] of Object.entries({ ...generic, ...positional })) {
        execution.options[key] ??= value
      }
    }
    return session.execute(execution, true)
  }

  // greedy 模式只在最后一个 separator 处切分，前面的内容整体交给首指令。
  function splitSegments(tokens: Token[]) {
    if (config.pipe === 'greedy') {
      for (let i = tokens.length - 1; i >= 0; i--) {
        const token = tokens[i]
        if (token.quoted || !token.content.startsWith(config.separator)) continue
        const left = tokens.slice(0, i)
        const right = tokens.slice(i + 1)
        const rest = token.content.slice(config.separator.length)
        if (rest) right.unshift({ ...token, content: rest })
        if (left.length) left[left.length - 1] = { ...left[left.length - 1], terminator: '' }
        return [left, right]
      }
      return [tokens]
    }
    const segments: Token[][] = [[]]
    let current = segments[0]
    for (const token of tokens) {
      if (!token.quoted && token.content.startsWith(config.separator)) {
        current[current.length - 1].terminator = ''
        segments.push(current = [])
        token.content = token.content.slice(config.separator.length)
        if (token.content)
          current.push(token)
      }
      else {
        current.push(token)
      }
    }
    return segments
  }

  async function executeWithPipe(argv: Argv, session: Session = argv.session!) {
    await resolveInterpolation(argv, session)
    const segments = splitSegments(argv.tokens || [])
    const tail = segments[segments.length - 1]
    if (tail.length)
      tail[tail.length - 1].terminator = ''
    const count = segments.length
    let index = 0
    argv.tokens = segments.shift() || []
    let elements = await executeSegment(argv, session, index, count)
    while (segments.length) {
      index += 1
      argv.tokens = segments.shift()!
      argv.name = argv.tokens.shift()!.content || config.echo
      if (argv.tokens.length) {
        argv.tokens[argv.tokens.length - 1].terminator
          = argv.name === 'xargs' ? ` ${config.arguments} ` : ' '
      }
      argv.tokens.push(...Argv.parse(elements.join('')).tokens || [])
      if (argv.tokens.length) {
        const lastToken = argv.tokens[argv.tokens.length - 1]
        lastToken.terminator = lastToken.terminator.trimEnd()
      }
      elements = await executeSegment(argv, session, index, count)
    }
    return elements
  }

  // 与 attach 阶段一致地去掉命令前缀。
  function stripCommandPrefix(session: Session) {
    let content = session.stripped.content
    const value = session.resolve(ctx.koishi.config.prefix)
    const prefixes = (Array.isArray(value) ? value : [value || ''])
      .map(source => h.escape(source))
      .sort()
      .reverse()
    for (const prefix of prefixes) {
      if (!content.startsWith(prefix)) continue
      content = content.slice(prefix.length)
      break
    }
    return content
  }

  // 解析首指令（支持子命令）。
  function resolveLeadingCommand(tokens: Token[], session: Session) {
    const segments: string[] = []
    let command: Command | undefined
    for (const token of tokens) {
      segments.push(token.content)
      const resolved = ctx.$commander.resolve(segments.join('.'), session)
      if (!resolved) break
      command = resolved
      if (resolved._arguments.length) break
    }
    return command
  }

  if (config.pipe !== 'none') {
    ctx.middleware(async (session, next) => {
      if (!session.content || !session.content.includes(config.separator))
        return next()
      // 多行消息通常是脚本，跳过管道处理
      if (config.skipNewline && session.content.includes('\n'))
        return next()
      const content = stripCommandPrefix(session)
      const argv = Argv.parse(content)
      if (config.pipe !== 'always') {
        const command = resolveLeadingCommand(argv.tokens || [], session)
        // always 以外的模式都要求首指令是一个有效命令
        if (!command)
          return next()
        // non-greedy 让出任何声明了 greedy 参数的命令（rawtext、text、el 等）
        if (config.pipe === 'non-greedy' && command._arguments.some(decl => decl.type && ctx.$commander.resolveDomain(decl.type).greedy))
          return next()
        // greedy 要求末段也是有效指令，中间内容整体交给首指令
        if (config.pipe === 'greedy') {
          const segments = splitSegments(argv.tokens || [])
          const last = segments[segments.length - 1]
          if (segments.length < 2 || !last.length || !resolveLeadingCommand(last, session))
            return next()
        }
      }
      return await executeWithPipe(argv, session)
    }, true)
  }

  ctx.command(`xargs <command:text> ${config.arguments} <arguments:text>`)
    .option('max-args', '-n <count:posint>')
    .option('max-args', '-1', { value: 1 })
    .option('delimiter', '-d <delim:string>')
    .option('delimiter', '-b, --break', { value: '<br/>' })
    .option('delimiter', '-m, --message', { value: '<message/>' })
    .action(({ session, options }, message) => {
      if (!session)
        return Promise.resolve('')
      let [source, args] = message.split(` ${config.arguments} `)
      if (!args?.trim())
        [source, args] = [config.echo, message]
      const [name, ...baseArgs] = Argv.parse(source).tokens || []
      if (baseArgs.length)
        baseArgs[baseArgs.length - 1].terminator = ' '
      const command = ctx.$commander.get(name.content, session)
      const tokens = Argv.parse(args).tokens || []
      const chunks: (typeof tokens)[] = []
      const chunkSize = options?.['max-args'] || tokens.length
      while (tokens.length)
        chunks.push(tokens.splice(0, chunkSize))
      const promises = chunks.map(async (chunk) => {
        chunk[chunk.length - 1].terminator = ''
        const argv = command.parse({ tokens: [...baseArgs, ...chunk] })
        return (await session.execute(argv, true)).join('')
      }, true)
      let delimiter = options?.delimiter ? h.escape(options.delimiter) : ''
      for (const element of config.whitelist)
        delimiter = delimiter.replaceAll(h.escape(element), element)
      return Promise.all(promises).then(result => result.join(delimiter))
    })
}

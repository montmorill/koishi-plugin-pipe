import type { Command, Context, Session, Token } from 'koishi'
import { Argv, clone, h, Schema } from 'koishi'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'

export const name = 'pipe'

export const inject = ['koishi']

export interface Config {
  pipe: 'always' | 'valid' | 'non-rawtext' | 'non-greedy' | 'none'
  xargs: boolean
  echo: string
  whitelist: string[]
  separator: string
  arguments: string
  terminal: Record<string, Record<string, unknown>>
}

export const Config: Schema<Config> = Schema.intersect([
  Schema.object({
    pipe: Schema.union([
      Schema.const('always'),
      Schema.const('valid'),
      Schema.const('non-rawtext'),
      Schema.const('non-greedy'),
      Schema.const('none'),
    ]).default('valid'),
    xargs: Schema.boolean().default(true),
    echo: Schema.string().default('echo'),
    whitelist: Schema.array(Schema.string()).default(['<br/>', '<message/>']),
  }),
  Schema.object({
    separator: Schema.string().default('|'),
    arguments: Schema.string().default('--'),
    terminal: Schema.dict(Schema.dict(Schema.any())).default({}),
  }),
]).i18n({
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

  async function executeWithPipe(argv: Argv, session: Session = argv.session!) {
    await resolveInterpolation(argv, session)
    const segments: Token[][] = [[]]
    let current = segments[0]
    for (const token of argv.tokens || []) {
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
    current[current.length - 1].terminator = ''
    argv.tokens = segments.shift() || []
    let elements = await session.execute(clone(argv), true)
    while (segments.length) {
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
      // eslint-disable-next-line ts/ban-ts-comment
      if (!segments.length && argv.name in config.terminal) // @ts-ignore
        Object.assign(argv.options ??= {}, clone(config.terminal[argv.name]))
      elements = await session.execute(clone(argv), true)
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

  // 解析去掉前缀后的首指令（支持子命令）。
  function resolveLeadingCommand(content: string, session: Session) {
    const segments: string[] = []
    let command: Command | undefined
    for (const token of Argv.parse(content).tokens || []) {
      segments.push(token.content)
      const resolved = ctx.$commander.resolve(segments.join('.'), session)
      if (!resolved) break
      command = resolved
      if (resolved._arguments.length) break
    }
    return command
  }

  config.pipe !== 'none' && ctx.middleware(async (session, next) => {
    if (!session.content || !session.content.includes(config.separator))
      return next()
    const content = stripCommandPrefix(session)
    if (config.pipe !== 'always') {
      const command = resolveLeadingCommand(content, session)
      // always 以外的模式都要求首指令是一个有效命令
      if (!command)
        return next()
      // non-rawtext 让出声明了 rawtext 参数的命令（如 exec 的 shell 命令）
      if (config.pipe === 'non-rawtext' && command._arguments.some(decl => decl.type === 'rawtext'))
        return next()
      // non-greedy 让出任何声明了 greedy 参数的命令（text、el 等）
      if (config.pipe === 'non-greedy' && command._arguments.some(decl => decl.type && ctx.$commander.resolveDomain(decl.type).greedy))
        return next()
    }
    return await executeWithPipe(Argv.parse(content), session)
  }, true)

  config.xargs && ctx.command(`xargs <command:text> ${config.arguments} <arguments:text>`)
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

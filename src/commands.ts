/**
 * 指令注册：nh.search / nh.download / nh.popular / nh.random。
 */
import { Command, Session, Context, h } from 'koishi'
import type { Config } from './config'
import { logger, getErrorMessage } from './utils'
import { ApiService } from './services/api'
import { normalizeSortOption } from './services/api'
import { NhentaiService } from './services/nhentai'
import { MenuService } from './services/menu'
import { handleIdSearch, handleKeywordSearch, handleKeywordSearchWithMenu, handleIdSearchWithMenu, handleRandomWithInteraction, handleGalleryInfo, sessionScope, SearchOptions } from './handlers'
import { handleCancelCommand, handleDownloadCommand, handleRetryCommand, DownloadOptions } from './handlers'
import { galleryIdRegex, LANGUAGE_DISPLAY_MAP, VALID_SORT_OPTIONS, VALID_LANG_OPTIONS } from './constants'
import { MESSAGES } from './messages'

export function registerSearchCommands(
  ctx: Context,
  config: Config,
  getApiService: () => ApiService,
  getNhentaiService: () => NhentaiService,
  getMenuService: () => MenuService | null,
  ensureInitialized: (session: Session) => boolean,
): Command {
  const nhCmd = ctx.command('nh', 'nhentai 漫画搜索与下载').alias('nhentai')

  nhCmd
    .subcommand('.search [...query:string]', '按关键词或作品 ID 搜索')
    .alias('nh搜索', 'nhsearch', 'nh search')
    .option('sort', '-s <value:string> 排序：date / popular / popular-today / popular-week / popular-month，可简写 today / week / month')
    .option('lang', '-l <value:string> 语言筛选：chinese / japanese / english / all')
    .option('limit', '-n <count:number> 本次展示条数（覆盖配置值）')
    .option('grid', '--grid 强制使用图片菜单')
    .option('text', '--text 强制使用文字列表')
    .option('noTags', '--no-tags 文字列表不展示标签')
    .option('forward', '--forward 文字列表使用合并转发')
    .action(async ({ session, options }, ...queryParts) => {
      if (!session) return
      options = options || {}
      if (!ensureInitialized(session)) return

      const query = queryParts.join(' ').trim()
      if (!query && !options.sort) {
        return session.send(MESSAGES.missingSearchInput)
      }

      const apiService = getApiService()
      const nhentaiService = getNhentaiService()
      const menuService = getMenuService()

      // 排序取值来自官方 /search 的 sort 枚举，同时接受 today / week / month 简写
      const sort = normalizeSortOption(options.sort)
      if (options.sort && !sort) {
        return session.send(
          MESSAGES.invalidSort(options.sort, VALID_SORT_OPTIONS),
        )
      }
      if (options.lang && !VALID_LANG_OPTIONS.includes(options.lang as any)) {
        return session.send(MESSAGES.invalidLanguage(options.lang))
      }

      const searchOptions: SearchOptions = {
        sort,
        lang: options.lang as SearchOptions['lang'],
      }

      // 指令级覆盖：--text 强制文字，--grid 在有 canvas 时强制图片菜单
      const limitValue = Number.parseInt(String(options.limit ?? ''), 10)
      const limit = Number.isInteger(limitValue) && limitValue > 0 ? Math.min(limitValue, 25) : undefined
      const useMenu = !options.text && Boolean(menuService) && (Boolean(options.grid) || config.searchMode === 'menu')
      const textOptions = {
        useForward: options.forward ? true : config.textMode.useForward,
        showTags: options.noTags ? false : config.textMode.showTags,
        showLink: config.textMode.showLink,
        limit,
      }

      const displayQuery = query || '热门漫画'
      const effectiveLang = searchOptions.lang || config.defaultSearchLanguage
      const langDisplay = LANGUAGE_DISPLAY_MAP[effectiveLang]
      const searchMessage = `正在搜索 ${displayQuery}...${langDisplay ? `（语言：${langDisplay}）` : ''}`

      await session.send(h('quote', { id: session.messageId }) + searchMessage)
      try {
        if (query && /^\d+$/.test(query)) {
          if (useMenu && menuService) {
            await handleIdSearchWithMenu(session, query, nhentaiService, menuService, config)
          } else {
            await handleIdSearch(session, query, nhentaiService, config, {
              ...textOptions,
              promptDownload: true,
            })
          }
        } else {
          if (useMenu && menuService) {
            await handleKeywordSearchWithMenu(session, query, searchOptions, apiService, nhentaiService, menuService, config, { limit })
          } else {
            await handleKeywordSearch(session, query, searchOptions, apiService, nhentaiService, config, textOptions)
          }
        }
      } catch (error: any) {
        logger.error(`[搜索] 命令执行失败: %o`, error)
        await session.send(h('quote', { id: session.messageId }) + `指令执行失败: ${getErrorMessage(error)}`)
      }
    })

  return nhCmd
}

export function registerDownloadCommands(
  ctx: Context,
  config: Config,
  getNhentaiService: () => NhentaiService,
  getMenuService: () => MenuService | null,
  ensureInitialized: (session: Session) => boolean,
  nhCmd: Command,
): void {
  nhCmd
    .subcommand('.download <idOrUrl>', '下载作品')
    .alias('nh下载', 'nhdownload', 'nh download')
    .option('pdf', '-p 以 PDF 文件发送')
    .option('zip', '-z 以 ZIP 压缩包发送')
    .option('image', '-i 逐张发送图片')
    .option('key', '-k <password:string> 为 PDF / ZIP 设置密码')
    .option('noPassword', '--no-password 不加密，忽略默认密码')
    .option('pages', '-r <pages:string> 页码范围，例如 1-20、1,3,5')
    .action(async ({ session, options }, idOrUrl) => {
      if (!session) return
      options = options || {}
      if (!ensureInitialized(session)) return
      if (!idOrUrl) return session.send(MESSAGES.missingDownloadInput)

      const nhentaiService = getNhentaiService()
      // 支持 nh.download 3：优先把 1-2 位数字当成上一次列表的序号
      let target = idOrUrl.trim()
      if (/^\d{1,2}$/.test(target)) {
        const picked = nhentaiService.listings.pick(sessionScope(session), Number.parseInt(target, 10))
        if (picked?.id) target = String(picked.id)
      }
      const match = target.match(galleryIdRegex)
      if (!match || !match[1]) return session.send(MESSAGES.invalidGalleryInput)

      const id = match[1]
      await session.send(h('quote', { id: session.messageId }) + `正在解析画廊 ${id}...`)

      try {
        await handleDownloadCommand(session, id, options as DownloadOptions, nhentaiService, config, ctx.baseDir)
      } catch (error: any) {
        logger.error(`[下载] 任务 ID ${id} 失败: %o`, error)
        await session.send(h('quote', { id: session.messageId }) + `指令执行失败: ${getErrorMessage(error)}`)
      }
    })

  nhCmd
    .subcommand('.info <idOrUrl>', '查看作品详情')
    .alias('nh详情', 'nhinfo', 'nh info')
    .action(async ({ session }, idOrUrl) => {
      if (!session) return
      if (!ensureInitialized(session)) return
      if (!idOrUrl) return session.send(MESSAGES.missingInfoInput)
      const match = idOrUrl.trim().match(galleryIdRegex)
      if (!match || !match[1]) return session.send(MESSAGES.invalidGalleryInput)
      await handleGalleryInfo(
        session,
        match[1],
        getNhentaiService(),
        getMenuService(),
        config,
      )
    })

  nhCmd
    .subcommand('.cancel', '取消当前会话所有进行中的下载')
    .alias('nh取消', 'nhcancel')
    .action(async ({ session }) => {
      if (!session) return
      if (!ensureInitialized(session)) return
      await handleCancelCommand(session, getNhentaiService())
    })

  nhCmd
    .subcommand('.retry', '只补下上一次逐张下载失败的页')
    .alias('nh重试', 'nhretry')
    .action(async ({ session }) => {
      if (!session) return
      if (!ensureInitialized(session)) return
      await handleRetryCommand(session, getNhentaiService(), config, ctx.baseDir)
    })
}

export function registerRandomCommands(
  config: Config,
  getNhentaiService: () => NhentaiService,
  getMenuService: () => MenuService | null,
  ensureInitialized: (session: Session) => boolean,
  nhCmd: Command,
): void {
  nhCmd
    .subcommand('.random', '随机推荐，Y 下载、F 换一个、N 退出')
    .alias('nh随机', 'nhrandom', 'nh random')
    .action(async ({ session }) => {
      if (!session) return
      if (!ensureInitialized(session)) return

      const nhentaiService = getNhentaiService()
      const menuService = getMenuService()
      await session.send(h('quote', { id: session.messageId }) + '正在进行一次天降好运...')

      try {
        await handleRandomWithInteraction(session, nhentaiService, menuService, config)
      } catch (error: any) {
        logger.error(`[随机] 命令执行失败: %o`, error)
        await session.send(h('quote', { id: session.messageId }) + `指令执行失败: ${getErrorMessage(error)}`)
      }
    })

  nhCmd
    .subcommand('.popular', '今日热门，等价于 nh.search -s popular-today')
    .alias('nh热门', 'nhpopular', 'nh popular')
    .action(async ({ session }) => {
      if (!session) return
      return session.execute('nh.search -s popular-today')
    })
}

export function registerAllCommands(
  ctx: Context,
  config: Config,
  getApiService: () => ApiService,
  getNhentaiService: () => NhentaiService,
  getMenuService: () => MenuService | null,
  ensureInitialized: (session: Session) => boolean,
): void {
  const nhCmd = registerSearchCommands(ctx, config, getApiService, getNhentaiService, getMenuService, ensureInitialized)
  registerDownloadCommands(ctx, config, getNhentaiService, getMenuService, ensureInitialized, nhCmd)
  registerRandomCommands(config, getNhentaiService, getMenuService, ensureInitialized, nhCmd)
}

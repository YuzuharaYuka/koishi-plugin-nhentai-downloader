/**
 * 交互流程：搜索结果展示、分页翻页、下载确认与结果发送。
 */
import { Session, h } from 'koishi'
import type { Config } from './config'
import { logger, bufferToDataURI, sleep, getErrorMessage, parsePageRange } from './utils'
import { MESSAGES } from './messages'
import type { SearchResult, Tag, MenuGallery } from './types'
import { ApiService } from './services/api'
import { NhentaiService } from './services/nhentai'
import { MenuService } from './services/menu'
import { BUFFER_WARN_SIZE, FORWARD_SUPPORTED_PLATFORMS, TAG_DISPLAY_LIMIT, type ValidSortOption } from './constants'
import { CANCELLED } from './services/task'
import { canvasAvailable } from './processors/canvas-processor'
import { readFile, rm, stat } from 'fs/promises'
import { pathToFileURL } from 'url'

export interface DownloadOptions {
  pdf?: boolean
  zip?: boolean
  image?: boolean
  key?: string
  noPassword?: boolean
  pages?: string
}

export interface SearchOptions {
  sort?: ValidSortOption
  lang?: 'chinese' | 'japanese' | 'english' | 'all'
}

const NEXT_INPUT = /^(f+|下一页|下页|下|翻页|next|more)$/i
const PREV_INPUT = /^(b+|上一页|上页|上|prev|back)$/i
const EXIT_INPUT = /^(n+|q|退出|取消|结束|exit|quit)$/i
const YES_INPUT = /^(y|yes|下载|下|好|是)$/i
const REFRESH_INPUT = /^(f|换|换一个|下一个|next)$/i
const NO_INPUT = /^(n|no|退出|取消|结束|quit)$/i

function formatMegabytes(size: number): string {
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 等待当前用户的下一条消息。
 * 群里其他人说话不会打断交互，消息本身照常向下传递；超时返回 undefined。
 * 与 ehentai-downloader 的 promptAnswer 保持一致。
 */
async function promptAnswer(session: Session, timeoutMs: number): Promise<string | undefined> {
  const ownerId = session.userId
  while (true) {
    const value: string | null | undefined = await session.prompt((incoming: Session) => {
      if (ownerId && incoming.userId !== ownerId) return null
      const text = (incoming.elements ?? []).join('').trim()
      return text || null
    }, { timeout: timeoutMs })
    if (value === undefined) return undefined
    if (value === null) continue
    return String(value).trim()
  }
}

async function reportSendFailure(session: Session, filename: string, error: unknown): Promise<void> {
  logger.warn('发送 %s 失败: %o', filename, error)
  const hint = MESSAGES.sendFailed(filename, getErrorMessage(error))
  await session.send(hint).catch(() => undefined)
}

export interface SearchHandlerOptions {
  showTags?: boolean
  showLink?: boolean
  useForward?: boolean
  forwardSupportedPlatforms?: string[]
  /** 覆盖配置里的每页条数 */
  limit?: number
}

const tagTypeDisplayMap: Record<Tag['type'], string> = {
  parody: '原作',
  character: '角色',
  artist: '作者',
  group: '社团',
  language: '语言',
  category: '分类',
  tag: '标签',
}

async function sendWithOptionalForward(
  session: Session,
  content: h | h[],
  useForward: boolean,
  supportedPlatforms: string[],
): Promise<void> {
  const contentArray = Array.isArray(content) ? content : [content]

  if (useForward && supportedPlatforms.includes(session.platform)) {
    await session.send(h('message', { forward: true }, contentArray))
  } else {
    await session.send(contentArray.flatMap((m) => m.children || m))
  }
}

// 检查画廊是否被屏蔽
function isGalleryBlacklisted(gallery: MenuGallery): boolean {
  const searchGallery = gallery as any
  return searchGallery.blacklisted === true
}

function formatGalleryInfo(
  gallery: MenuGallery,
  displayIndex?: number,
  options: {
    showTags?: boolean
    showLink?: boolean
  } = {},
): h {
  const { showTags = true, showLink = true } = options
  const infoLines: string[] = []

  const isSearchGallery = typeof (gallery as any).thumbnail === 'string'

  let title = '📘 '
  if (typeof displayIndex === 'number') title += `【${displayIndex + 1}】 `

  if (isSearchGallery) {
    const sg = gallery as any
    title += sg.english_title || sg.japanese_title || `ID ${sg.id}`
  } else {
    const fg = gallery as any
    title += fg.title?.pretty || fg.title?.english || fg.title?.japanese || 'N/A'
  }
  infoLines.push(title)

  infoLines.push(`🆔 ID: ${gallery.id || 'N/A'}`)

  // 仅 Gallery 才有这些信息
  if (!isSearchGallery) {
    const fg = gallery as any
    infoLines.push(`页数: ${fg.num_pages || 'N/A'}`)
    infoLines.push(`收藏: ${fg.num_favorites || 'N/A'}`)
    if (fg.upload_date) {
      infoLines.push(`上传于: ${new Date(fg.upload_date * 1000).toLocaleDateString('zh-CN')}`)
    }
  } else {
    const sg = gallery as any
    infoLines.push(`页数: ${sg.num_pages || 'N/A'}`)
    // GalleryListItem 也带有 num_favorites，可直接展示
    if (typeof sg.num_favorites === 'number') {
      infoLines.push(`收藏: ${sg.num_favorites}`)
    }
  }

  // 仅 Gallery 才有标签
  if (!isSearchGallery && showTags) {
    const fg = gallery as any
    const tagsByType = (fg.tags || []).reduce((acc: any, tag: any) => {
      if (!acc[tag.type]) acc[tag.type] = []
      acc[tag.type].push(tag.name)
      return acc
    }, {} as Record<any, string[]>)

    for (const type in tagTypeDisplayMap) {
      const key = type as keyof typeof tagTypeDisplayMap
      if (tagsByType[key]) {
        let names = tagsByType[key] as string[]

        if (key === 'language') {
          names = names.map((name: string) => name.replace(/\b\w/g, (l: string) => l.toUpperCase()))
        } else if (key === 'tag' && names.length > TAG_DISPLAY_LIMIT) {
          names = [...names.slice(0, TAG_DISPLAY_LIMIT), '...']
        }

        infoLines.push(`${tagTypeDisplayMap[key]}: ${names.join(', ')}`)
      }
    }
  }

  if (showLink && gallery.id) {
    infoLines.push(`链接: https://nhentai.net/g/${gallery.id}/`)
  }

  return h('p', infoLines.join('\n'))
}

function buildSearchQuery(
  query: string,
  lang: SearchOptions['lang'],
): string {
  const baseQuery = query.trim()
  // 已有语言过滤则直接返回
  if (baseQuery.includes('language:') || baseQuery.includes('汉化')) return baseQuery
  // 未指定或指定 'all' 则不添加语言过滤
  const result = (lang && lang !== 'all') ? `${baseQuery} language:${lang}`.trim() : baseQuery
  return result || 'pages:>0'
}

// 分页状态
interface PaginationState {
  allResults: MenuGallery[]
  totalApiPages: number
  fetchedApiPage: number
  currentDisplayPage: number
}

function createPaginationState(initialResult: SearchResult): PaginationState {
  // 过滤被屏蔽的画廊
  const filteredResults = initialResult.result.filter((g) => !isGalleryBlacklisted(g))
  if (filteredResults.length < initialResult.result.length) {
    logger.info(`已过滤 ${initialResult.result.length - filteredResults.length} 个被屏蔽的画廊`)
  }
  return {
    allResults: filteredResults as MenuGallery[],
    totalApiPages: initialResult.num_pages,
    fetchedApiPage: 1,
    currentDisplayPage: 1,
  }
}

async function fetchMoreResults(
  state: PaginationState,
  effectiveQuery: string,
  sort: SearchOptions['sort'],
  apiService: ApiService,
): Promise<boolean> {
  const result = await apiService.searchGalleries(effectiveQuery, state.fetchedApiPage + 1, sort)
  if (!result) return false
  if (!result.result || result.result.length === 0) return false
  // 过滤已被屏蔽的画廊
  const filteredResults = result.result.filter((g) => !isGalleryBlacklisted(g))
  if (filteredResults.length < result.result.length) {
    logger.debug(`已过滤 ${result.result.length - filteredResults.length} 个被屏蔽的画廊`)
  }
  state.allResults.push(...(filteredResults as MenuGallery[]))
  if (result.num_pages > state.totalApiPages) state.totalApiPages = result.num_pages
  state.fetchedApiPage++
  return true
}

function buildPromptMessage(
  currentPage: number,
  totalPages: number,
  startIndex: number,
  endIndex: number,
  totalResults: number
): string {
  const position = `当前第 ${currentPage}/${totalPages} 页 (显示第 ${startIndex + 1}-${endIndex} 项，共约 ${totalResults} 项)`
  const prompts = ['回复序号下载']
  if (currentPage > 1) prompts.push('[B]上一页')
  if (currentPage < totalPages) prompts.push('[F]下一页')
  prompts.push('[N]退出')
  return `${position}\n${prompts.join('，')}。`
}

async function handlePagination(
  session: Session,
  query: string,
  initialResult: SearchResult,
  effectiveQuery: string,
  sort: SearchOptions['sort'],
  limit: number,
  apiService: ApiService,
  config: Config,
  displayHandler: (
    displayedResults: MenuGallery[],
    startIndex: number,
    totalResults: number
  ) => Promise<void>,
  onDownload: (galleryId: string) => Promise<void>,
): Promise<void> {
  const state = createPaginationState(initialResult)
  let misses = 0

  while (true) {
    const startIndex = (state.currentDisplayPage - 1) * limit
    const endIndex = startIndex + limit

    let loadFailed = false
    while (endIndex > state.allResults.length && state.fetchedApiPage < state.totalApiPages) {
      const success = await fetchMoreResults(state, effectiveQuery, sort, apiService)
      if (!success) {
        // 加载失败，停止尝试加载更多
        loadFailed = true
        break
      }
    }

    const displayedResults = state.allResults.slice(startIndex, endIndex)

    if (displayedResults.length === 0) {
      if (state.currentDisplayPage > 1) {
        if (loadFailed) {
          await session.send(MESSAGES.loadMoreFailed)
        } else {
          await session.send(MESSAGES.noMoreResults)
        }
        state.currentDisplayPage--
        continue
      } else {
        if (loadFailed) {
          await session.send(MESSAGES.searchFailed)
        } else {
          await session.send(MESSAGES.noResults(query))
        }
        break
      }
    }

    // 计算实际的总结果数：官方 /search 现在会直接返回 total，优先采用
    const totalResults =
      initialResult.total ??
      (initialResult.num_pages === 1
        ? initialResult.result.length
        : initialResult.num_pages * initialResult.per_page)

    await displayHandler(displayedResults, startIndex, totalResults)

    const totalDisplayPages = Math.ceil(totalResults / limit), actualEndIndex = Math.min(endIndex, state.allResults.length)
    await session.send(buildPromptMessage(
      state.currentDisplayPage,
      totalDisplayPages,
      startIndex,
      actualEndIndex,
      totalResults
    ))

    const reply = await promptAnswer(session, config.promptTimeout * 1000)
    if (!reply) {
      await session.send(MESSAGES.operationTimeout)
      break
    }

    const outcome = await handleUserInput(
      reply,
      state,
      displayedResults,
      totalDisplayPages,
      session,
      onDownload,
    )
    if (outcome === 'break') break
    if (outcome === 'invalid') {
      misses++
      if (misses >= 2) {
        await session.send(MESSAGES.promptExitAfterMisses(displayedResults.length))
        break
      }
      await session.send(MESSAGES.promptRetry(displayedResults.length))
      continue
    }
    misses = 0
  }
}

async function handleUserInput(
  reply: string,
  state: PaginationState,
  displayedResults: MenuGallery[],
  totalDisplayPages: number,
  session: Session,
  onDownload: (galleryId: string) => Promise<void>,
): Promise<'continue' | 'break' | 'invalid'> {
  const text = reply.trim()

  if (EXIT_INPUT.test(text)) {
    await session.send(MESSAGES.operationCancelled)
    return 'break'
  }

  if (NEXT_INPUT.test(text)) {
    if (state.currentDisplayPage >= totalDisplayPages) {
      await session.send(MESSAGES.alreadyLastPage)
    } else {
      state.currentDisplayPage++
    }
    return 'continue'
  }

  if (PREV_INPUT.test(text)) {
    if (state.currentDisplayPage <= 1) {
      await session.send(MESSAGES.alreadyFirstPage)
    } else {
      state.currentDisplayPage--
    }
    return 'continue'
  }

  if (/^\d+$/.test(text)) {
    const selectedIndex = parseInt(text, 10) - 1
    if (selectedIndex >= 0 && selectedIndex < displayedResults.length) {
      const gallery = displayedResults[selectedIndex]
      if (gallery?.id) {
        await onDownload(String(gallery.id))
        return 'break'
      }
    }
    return 'invalid'
  }

  return 'invalid'
}

export async function handleRandomWithInteraction(
  session: Session,
  nhentaiService: NhentaiService,
  menuService: MenuService | null,
  config: Config,
): Promise<void> {
  while (true) {
    try {
      const randomId = await nhentaiService.getRandomGalleryId()
      if (!randomId) {
        await session.send(MESSAGES.randomIdFailed)
        break
      }

      if (config.searchMode === 'menu' && menuService) {
        // 菜单模式
        const result = await nhentaiService.getGalleryWithCover(randomId, { watermark: false })
        if (!result) {
          await session.send(MESSAGES.galleryInfoFailed(randomId))
          break
        }

        const { gallery, cover } = result
        nhentaiService.listings.save(sessionScope(session), [gallery], 1)
        const coverBuffer = cover ? cover.buffer : Buffer.alloc(0)

        try {
          await menuService.sendDetailMenu(session, gallery, coverBuffer, true)
          await session.send(MESSAGES.randomPrompt)

          const reply = await promptAnswer(session, config.promptTimeout * 1000)
          if (!reply) {
            await session.send(MESSAGES.operationTimeout)
            break
          }

          const text = reply.trim()
          if (YES_INPUT.test(text)) {
            await session.execute(`nh.download ${randomId}`)
            break
          } else if (REFRESH_INPUT.test(text)) {
            await session.send(MESSAGES.randomLoading)
            continue
          } else if (NO_INPUT.test(text)) {
            await session.send(MESSAGES.operationCancelled)
            break
          } else {
            await session.send(MESSAGES.invalidInputCancelled)
            break
          }
        } catch (error: any) {
          logger.error(`详细菜单处理失败: ${getErrorMessage(error)}`)
          await session.send(MESSAGES.menuFallback)
          // 切换到文本模式
          await handleRandomWithTextMode(session, randomId, nhentaiService, config)
          break
        }
      } else {
        // 文本模式
        await handleRandomWithTextMode(session, randomId, nhentaiService, config)
        break
      }
    } catch (error: any) {
      logger.error(`[随机] 处理失败: %o`, error)
      await session.send(MESSAGES.operationFailed)
      break
    }
  }
}

async function handleRandomWithTextMode(
  session: Session,
  initialId: string,
  nhentaiService: NhentaiService,
  config: Config,
): Promise<void> {
  let currentId = initialId

  while (true) {
    const result = await nhentaiService.getGalleryWithCover(currentId)
    if (!result) {
      await session.send(MESSAGES.galleryInfoFailed(currentId))
      break
    }

    const { gallery, cover } = result
    nhentaiService.listings.save(sessionScope(session), [gallery], 1)
    const galleryNode = formatGalleryInfo(gallery, undefined, {
      showTags: config.textMode.showTags,
      showLink: config.textMode.showLink,
    })
    const messageContent = h('message', {}, galleryNode)
    if (cover && cover.buffer && config.textMode.showThumbnails) {
      messageContent.children.push(h.image(bufferToDataURI(cover.buffer, `image/${cover.extension}`)))
    }

    await sendWithOptionalForward(
      session,
      messageContent,
      config.textMode.useForward,
      FORWARD_SUPPORTED_PLATFORMS,
    )

    await session.send(MESSAGES.randomPrompt)
    const reply = await promptAnswer(session, config.promptTimeout * 1000)

    if (!reply) {
      await session.send(MESSAGES.operationTimeout)
      break
    }

    const text = reply.trim()
    if (YES_INPUT.test(text)) {
      await session.execute(`nh.download ${currentId}`)
      break
    } else if (REFRESH_INPUT.test(text)) {
      await session.send(MESSAGES.randomLoading)
      const randomId = await nhentaiService.getRandomGalleryId()
      if (!randomId) {
        await session.send(MESSAGES.randomIdFailedShort)
        break
      }
      currentId = randomId
      continue
    } else if (NO_INPUT.test(text)) {
      await session.send(MESSAGES.operationCancelled)
      break
    } else {
      await session.send(MESSAGES.invalidInputCancelled)
      break
    }
  }
}

export async function handleIdSearchWithMenu(
  session: Session,
  id: string,
  nhentaiService: NhentaiService,
  menuService: MenuService,
  config: Config,
): Promise<void> {
  // 详情卡片会把封面合成进图片，无需水印
  const result = await nhentaiService.getGalleryWithCover(id, { watermark: false })
  if (!result) {
    await session.send(MESSAGES.galleryInfoFailed(id))
    return
  }

  const { gallery, cover } = result
  nhentaiService.listings.save(sessionScope(session), [gallery], 1)
  const coverBuffer = cover ? cover.buffer : Buffer.alloc(0)

  try {
    await menuService.sendDetailMenu(session, gallery, coverBuffer, false)

    const reply = await promptAnswer(session, config.promptTimeout * 1000)
    if (!reply) {
      await session.send(MESSAGES.operationTimeout)
    } else if (YES_INPUT.test(reply.trim())) {
      await session.execute(`nh.download ${id}`)
    } else if (NO_INPUT.test(reply.trim())) {
      await session.send(MESSAGES.operationCancelled)
    } else {
       await session.send(MESSAGES.invalidInputCancelled)
    }

  } catch (error: any) {
    logger.error(`详细菜单处理失败: ${getErrorMessage(error)}`)
    await session.send(MESSAGES.menuFallback)
    await handleIdSearch(session, id, nhentaiService, config, {
      useForward: config.textMode.useForward,
      showTags: config.textMode.showTags,
      showLink: config.textMode.showLink,
      promptDownload: true
    })
  }
}

export async function handleGalleryInfo(
  session: Session,
  id: string,
  nhentaiService: NhentaiService,
  menuService: MenuService | null,
  config: Config,
): Promise<void> {
  await session.send(quote(session) + `正在获取画廊 ${id} 信息…`)
  const result = await nhentaiService.getGalleryWithCover(id, { watermark: false })
  if (!result) {
    await session.send(MESSAGES.galleryInfoFailed(id))
    return
  }

  const { gallery, cover } = result
  nhentaiService.listings.save(sessionScope(session), [gallery], 1)

  if (menuService && config.searchMode === 'menu') {
    try {
      await menuService.sendDetailMenu(session, gallery, cover?.buffer ?? Buffer.alloc(0), false)
      return
    } catch (error: any) {
      logger.warn(`详情菜单生成失败，回退文字：${getErrorMessage(error)}`)
    }
  }

  const galleryNode = formatGalleryInfo(gallery, undefined, {
    showTags: config.textMode.showTags,
    showLink: config.textMode.showLink,
  })
  const messageContent = h('message', {}, galleryNode)
  if (cover?.buffer && config.textMode.showThumbnails) {
    messageContent.children.push(h.image(bufferToDataURI(cover.buffer, `image/${cover.extension}`)))
  }
  await sendWithOptionalForward(
    session,
    messageContent,
    config.textMode.useForward,
    FORWARD_SUPPORTED_PLATFORMS,
  )
}

export async function handleIdSearch(
  session: Session,
  id: string,
  nhentaiService: NhentaiService,
  config: Config,
  options: SearchHandlerOptions & { promptDownload?: boolean } = {},
): Promise<void> {
  const { useForward = true, forwardSupportedPlatforms = FORWARD_SUPPORTED_PLATFORMS, promptDownload = false } = options

  const result = await nhentaiService.getGalleryWithCover(id)
  if (!result) {
    await session.send(MESSAGES.galleryInfoFailed(id))
    return
  }

  const { gallery, cover } = result
  nhentaiService.listings.save(sessionScope(session), [gallery], 1)
  const galleryNode = formatGalleryInfo(gallery, undefined, {
    showTags: config.textMode.showTags,
    showLink: config.textMode.showLink,
  })
  const messageContent = h('message', {}, galleryNode)
  if (cover && cover.buffer && config.textMode.showThumbnails) {
    messageContent.children.push(h.image(bufferToDataURI(cover.buffer, `image/${cover.extension}`)))
  }

  await sendWithOptionalForward(session, messageContent, useForward, forwardSupportedPlatforms)

  if (promptDownload) {
    await session.send(MESSAGES.downloadPrompt(id))
    const reply = await promptAnswer(session, config.promptTimeout * 1000)
    if (!reply) {
      await session.send(MESSAGES.operationTimeout)
    } else if (YES_INPUT.test(reply.trim())) {
      await session.execute(`nh.download ${id}`)
    } else {
      await session.send(MESSAGES.operationCancelled)
    }
  }
}

export async function handleKeywordSearchWithMenu(
  session: Session,
  query: string,
  options: SearchOptions,
  apiService: ApiService,
  nhentaiService: NhentaiService,
  menuService: MenuService,
  config: Config,
  display: { limit?: number } = {},
): Promise<void> {
  const sort = options.sort, lang = options.lang || config.defaultSearchLanguage
  const maxMenuItems = config.menuMode.columns * config.menuMode.maxRows
  const limit = Math.min(
    25,
    Math.max(1, maxMenuItems),
    Math.max(1, display.limit ?? maxMenuItems),
  )
  const effectiveQuery = buildSearchQuery(query, lang)
  const initialResult = await apiService.searchGalleries(effectiveQuery, 1, sort)

  if (!initialResult || initialResult.result.length === 0) {
    await session.send(MESSAGES.noResults(query))
    return
  }

  try {
    await handlePagination(
      session,
      query,
      initialResult,
      effectiveQuery,
      sort,
      limit,
      apiService,
      config,
      async (displayedResults, startIndex, totalResults) => {
        const totalPages = Math.max(1, Math.ceil(totalResults / Math.max(limit, 1)))
        const page = Math.floor(startIndex / Math.max(limit, 1)) + 1
        nhentaiService.listings.save(sessionScope(session), displayedResults, page)
        await menuService.sendSearchMenu(session, displayedResults, totalResults, startIndex, { page, totalPages })
      },
      async (galleryId) => {
        await session.execute(`nh.download ${galleryId}`)
      },
    )
  } catch (error: any) {
    logger.error(`图片菜单处理失败: ${getErrorMessage(error)}`)
    await session.send(MESSAGES.searchMenuFallback)
    await handleKeywordSearch(session, query, options, apiService, nhentaiService, config)
  }
}

export async function handleKeywordSearch(
  session: Session,
  query: string,
  options: SearchOptions,
  apiService: ApiService,
  nhentaiService: NhentaiService,
  config: Config,
  handlerOptions: SearchHandlerOptions = {},
): Promise<void> {
  const {
    useForward = true,
    forwardSupportedPlatforms = FORWARD_SUPPORTED_PLATFORMS,
    showTags = true,
    showLink = true,
  } = handlerOptions

  const limit = Math.min(
    25,
    Math.max(1, handlerOptions.limit ?? (config.textMode.searchResultLimit > 0 ? config.textMode.searchResultLimit : 10)),
  ), sort = options.sort, lang = options.lang || config.defaultSearchLanguage
  const effectiveQuery = buildSearchQuery(query, lang)
  const initialResult = await apiService.searchGalleries(effectiveQuery, 1, sort)

  if (!initialResult || initialResult.result.length === 0) {
    await session.send(MESSAGES.noResults(query))
    return
  }

  await handlePagination(
    session,
    query,
    initialResult,
    effectiveQuery,
    sort,
    limit,
    apiService,
    config,
    async (displayedResults, startIndex, totalResults) => {
      nhentaiService.listings.save(sessionScope(session), displayedResults, Math.floor(startIndex / Math.max(limit, 1)) + 1)
      const covers = config.textMode.showThumbnails
        ? await nhentaiService.getCoversForGalleries(displayedResults)
        : new Map()
      const messageNodes = displayedResults.map((gallery, index) => {
        const galleryInfoNode = formatGalleryInfo(gallery, index, { showTags, showLink })
        // 缩略图 Map 的键统一为字符串（列表项 id 是数字，详情 id 是字符串）
        const cover = covers.get(String(gallery.id))
        const messageNode = h('message', {}, galleryInfoNode)
        if (cover && cover.buffer && config.textMode.showThumbnails) {
          messageNode.children.push(h.image(bufferToDataURI(cover.buffer, `image/${cover.extension}`)))
        }
        return messageNode
      })

      const totalDisplayPages = Math.ceil(totalResults / limit)
      const headerText = `共约 ${totalResults} 个结果, 当前显示 ${startIndex + 1}-${
        startIndex + displayedResults.length
      } (第 ${Math.floor(startIndex / limit) + 1} / ${totalDisplayPages} 页)`
      const header = h('message', {}, h('p', headerText))

      await sendWithOptionalForward(session, [header, ...messageNodes], useForward, forwardSupportedPlatforms)
    },
    async (galleryId) => {
      await session.execute(`nh.download ${galleryId}`)
    },
  )
}

/**
 * 任务完成提示里展示的作品名。
 *
 * PDF / ZIP 的 filename 带扩展名，逐张图片的 filename 是裸标题——
 * 早期实现按 '.' 切分去扩展名，裸标题会被整段丢掉，任务完成提示就成了空。
 */
export function outputDisplayName(filename: string): string {
  return filename.replace(/\.(pdf|zip)$/i, '')
}

/** 下载任务的会话作用域：同一用户在不同频道互不影响 */
export function sessionScope(session: Session): string {
  return `${session.platform}:${session.guildId ?? session.channelId}:${session.userId}`
}

/** 与 ehentai-downloader 一致的引用前缀 */
function quote(session: Session): string {
  return session.messageId ? `<quote id="${session.messageId}"/>` : ''
}

export async function handleDownloadCommand(
  session: Session,
  id: string,
  options: DownloadOptions,
  nhentaiService: NhentaiService,
  config: Config,
  baseDir?: string,
  retry?: { onlyIndexes: number[] },
): Promise<void> {
  let tempPdfPath: string | undefined, shouldCleanupPdf = false
  let tempZipPath: string | undefined
  let tempImageDir: string | undefined
  let sendFailed = false

  const outputType: 'pdf' | 'zip' | 'img' = options.pdf
    ? 'pdf'
    : options.zip
      ? 'zip'
      : options.image
        ? 'img'
        : retry
          ? 'img'
          : config.defaultOutput
  const password = options.noPassword
    ? undefined
    : options.key || config.defaultPassword

  const range = parsePageRange(options.pages)
  if (range.error) {
    await session.send(range.error)
    return
  }
  // parsePageRange 返回 1 起的页码，下载器内部按 0 起的图片索引过滤
  const onlyIndexes = range.indexes?.map((index) => index - 1) ?? retry?.onlyIndexes

  if (outputType === 'pdf' && !canvasAvailable()) {
    await session.send(MESSAGES.missingCanvasPdf)
    return
  }

  const key = sessionScope(session)
  const task = nhentaiService.tasks.start(key, id, outputType, 0)

  try {
    const result = await nhentaiService.downloadGallery(
      id,
      outputType,
      password,
      undefined,
      task,
      onlyIndexes ? { onlyIndexes } : {},
    )

    if ('error' in result) {
      if (result.error === CANCELLED) {
        await session.send(MESSAGES.downloadCancelled)
      } else {
        await session.send(result.error)
      }
      return
    }

    // 逐张模式记录失败页，便于 nh.retry 只补下这几页
    if (result.type === 'images') {
      tempImageDir = result.tempDir
      nhentaiService.tasks.setFailed(key, id, result.failedIndexes)
    }

    // 只有 PDF / ZIP 带扩展名；逐张图片的 filename 是裸标题，不能按 '.' 切分
    const displayName = outputDisplayName(result.filename)
    let successMessage = `任务完成: ${displayName}`
    if (result.type === 'images') {
      successMessage += `（${result.images.length} 张）`
    }
    if (['zip', 'pdf'].includes(result.type) && password) {
      successMessage += `\n密码: ${password}`
    }

    switch (result.type) {
      case 'pdf': {
        tempPdfPath = result.path
        shouldCleanupPdf = result.isTemporary
        const pdfSize = (await stat(tempPdfPath)).size
        if (config.fileSendMethod === 'buffer' && pdfSize > BUFFER_WARN_SIZE) {
          logger.warn(`PDF ${formatMegabytes(pdfSize)} 超过 ${formatMegabytes(BUFFER_WARN_SIZE)}，部分协议端可能因单帧上限断连`)
        }
        try {
          if (config.fileSendMethod === 'buffer') {
            await session.send(h.file(await readFile(tempPdfPath), 'application/pdf', { title: result.filename }))
          } else {
            await session.send(h.file(pathToFileURL(tempPdfPath).href, { title: result.filename }))
          }
        } catch (error) {
          sendFailed = true
          await reportSendFailure(session, result.filename, error)
        }
        break
      }

      case 'zip': {
        const zipPath = result.path
        tempZipPath = zipPath
        const zipSize = result.buffer?.length ?? (zipPath ? await stat(zipPath).then((s) => s.size).catch(() => 0) : 0)
        if (config.fileSendMethod === 'buffer' && zipSize > BUFFER_WARN_SIZE) {
          logger.warn(`ZIP ${formatMegabytes(zipSize)} 超过 ${formatMegabytes(BUFFER_WARN_SIZE)}，部分协议端可能因单帧上限断连`)
        }
        try {
          if (config.fileSendMethod === 'buffer') {
            const buffer = result.buffer ?? (zipPath ? await readFile(zipPath) : undefined)
            if (!buffer) throw new Error('ZIP 文件不存在')
            await session.send(h.file(buffer, 'application/zip', { title: result.filename }))
          } else if (zipPath) {
            await session.send(h.file(pathToFileURL(zipPath).href, { title: result.filename }))
          } else if (result.buffer) {
            // 兼容仍然返回 buffer 的调用方
            const fs = await import('fs/promises')
            const path = await import('path')
            const downloadDir = baseDir ? path.resolve(baseDir, config.downloadPath) : config.downloadPath
            tempZipPath = path.join(downloadDir, `temp_${id}_${Date.now()}.zip`)
            await fs.mkdir(path.dirname(tempZipPath), { recursive: true })
            await fs.writeFile(tempZipPath, result.buffer)
            await session.send(h.file(pathToFileURL(tempZipPath).href, { title: result.filename }))
          } else {
            throw new Error('ZIP 文件不存在')
          }
        } catch (error) {
          sendFailed = true
          await reportSendFailure(session, result.filename, error)
        }
        break
      }

      case 'images':
        const useForward = config.useForwardForDownload && FORWARD_SUPPORTED_PLATFORMS.includes(session.platform), imageElements = result.images

        const readImage = async (item: (typeof imageElements)[number]): Promise<Buffer | undefined> => {
          if (item.buffer?.length) return item.buffer
          if (!item.path) return undefined
          return readFile(item.path).catch(() => undefined)
        }

        if (useForward) {
          // 一次转发塞几十张图容易超过平台限制；逐批读取，避免把所有图片同时留在内存
          const batchSize = 20
          for (let i = 0; i < imageElements.length; i += batchSize) {
            const batch: ReturnType<typeof h>[] = []
            for (const item of imageElements.slice(i, i + batchSize)) {
              const buffer = await readImage(item)
              if (!buffer) continue
              batch.push(h('message', {}, [h.image(bufferToDataURI(buffer, `image/${item.extension}`))]))
            }
            if (!batch.length) continue
            await session.send(h('message', { forward: true }, batch))
            if (i + batchSize < imageElements.length) await sleep(600)
          }
        } else {
          for (let i = 0; i < imageElements.length; i++) {
            const { index, extension } = imageElements[i]
            const buffer = await readImage(imageElements[i])
            if (!buffer) continue
            await session.send(
              `正在发送图片: ${index + 1} / ${result.images.length + result.failedIndexes.length}` +
                h.image(bufferToDataURI(buffer, `image/${extension}`)),
            )
            await sleep(config.imageSendDelay * 1000)
          }
        }

        if (result.failedIndexes.length > 0) {
          const failedPages = result.failedIndexes.map((i) => i + 1).join(', ')
          await session.send(
            `有 ${result.failedIndexes.length} 张图片下载失败，页码为: ${failedPages}。发送 nh.retry 可只补下这几页。`,
          )
        }
        break
    }
    if (!sendFailed) await session.send(successMessage)
  } finally {
    nhentaiService.tasks.finish(task.key, task)
    if (tempImageDir) {
      await rm(tempImageDir, { recursive: true, force: true }).catch(() => undefined)
    }
    if (tempZipPath) {
      await rm(tempZipPath, { force: true }).catch(() => undefined)
    }
    if (tempPdfPath && shouldCleanupPdf) {
      try {
        await rm(tempPdfPath, { force: true })
        if (config.debug) logger.info(`临时 PDF 文件已清理: ${tempPdfPath}`)
      } catch (e) {
        if (config.debug) logger.warn('删除临时PDF文件失败: %o', e)
      }
    }
  }
}

/** nh.cancel：取消当前会话所有进行中的下载 */
export async function handleCancelCommand(session: Session, nhentaiService: NhentaiService): Promise<void> {
  const cancelled = nhentaiService.tasks.cancelScope(sessionScope(session))
  if (!cancelled.length) {
    await session.send(MESSAGES.noActiveTask)
    return
  }
  for (const task of cancelled) {
    const seconds = Math.round((Date.now() - task.startedAt) / 1000)
    logger.info(`用户取消下载: 画廊 ${task.galleryId}，已进行 ${seconds}s`)
  }
  if (cancelled.length === 1) {
    const task = cancelled[0]
    const seconds = Math.round((Date.now() - task.startedAt) / 1000)
    await session.send(`正在取消画廊 ${task.galleryId} 的下载（已进行 ${seconds}s）…`)
    return
  }
  const list = cancelled.map((task) => task.galleryId).join('、')
  await session.send(`正在取消 ${cancelled.length} 个下载：画廊 ${list}…`)
}

/** nh.retry：只补下上一次逐张下载失败的页 */
export async function handleRetryCommand(
  session: Session,
  nhentaiService: NhentaiService,
  config: Config,
  baseDir?: string,
): Promise<void> {
  const record = nhentaiService.tasks.takeFailed(sessionScope(session))
  if (!record) {
    await session.send(MESSAGES.noFailedTask)
    return
  }

  const pages = record.indexes.map((index) => index + 1).join(', ')
  await session.send(quote(session) + `正在重试画廊 ${record.galleryId} 的 ${record.indexes.length} 张失败图片（页码 ${pages}）…`)
  await handleDownloadCommand(
    session,
    record.galleryId,
    { image: true, noPassword: true } as DownloadOptions,
    nhentaiService,
    config,
    baseDir,
    { onlyIndexes: record.indexes },
  )
}

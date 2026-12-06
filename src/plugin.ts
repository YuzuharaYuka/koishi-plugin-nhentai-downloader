/**
 * 插件生命周期：按顺序装配接口、处理器、下载与菜单服务，并负责释放。
 */
import { Context, Session } from 'koishi'
import type { Config } from './config'
import { logger } from './utils'
import { MESSAGES } from './messages'
import { Processor, initCanvasProcessor } from './processor'
import { canvasAvailable } from './processors/canvas-processor'
import { ApiService } from './services/api'
import { NhentaiService } from './services/nhentai'
import { MenuService } from './services/menu'

// 插件主类，负责初始化和管理所有服务
export class NhentaiPlugin {
  private processor: Processor | null = null
  private apiService: ApiService
  private nhentaiService!: NhentaiService
  private menuService: MenuService | null = null
  private isInitialized = false
  private previousConfig: Config | null = null

  constructor(private ctx: Context, private config: Config) {
    this.apiService = new ApiService(ctx, config)
    logger.debug('NhentaiPlugin 实例已创建')
  }

  // 初始化插件，加载 Canvas 处理器并创建服务实例
  public async initialize(): Promise<void> {
    await initCanvasProcessor()
    logger.debug('Canvas 图片处理器加载成功')

    await this.apiService.initialize()
    this.processor = new Processor(this.ctx, this.config)
    await this.processor.initializeCache()
    this.nhentaiService = new NhentaiService(this.apiService, this.config, this.processor)

    // 初始化菜单服务：只要 canvas 可用就创建，搜索时可用 --grid / --text 覆盖
    if (canvasAvailable()) {
      this.menuService = new MenuService(this.config, this.nhentaiService)
      logger.debug('图片菜单服务已启用')
    } else {
      logger.warn('未加载 @napi-rs/canvas，搜索结果改用文字列表')
    }

    this.isInitialized = true
  }

  // 确保插件已初始化，否则向用户发送提示
  public ensureInitialized(session: Session): boolean {
    if (!this.isInitialized) {
      void session.send(MESSAGES.initializing).catch(() => undefined)
      return false
    }
    return true
  }

  // 获取 ApiService 实例
  public getApiService(): ApiService {
    return this.apiService
  }

  // 获取 NhentaiService 实例
  public getNhentaiService(): NhentaiService {
    return this.nhentaiService
  }

  // 获取 MenuService 实例
  public getMenuService(): MenuService | null {
    return this.menuService
  }

  // 获取插件配置
  public getConfig(): Config {
    return this.config
  }

  // 获取上次配置
  public getPreviousConfig(): Config | null {
    return this.previousConfig
  }

  // 设置上次配置
  public setPreviousConfig(config: Config): void {
    this.previousConfig = config
  }

  // 清理插件资源，支持热重载
  public dispose(): void {
    this.nhentaiService?.tasks.clear()
    this.nhentaiService?.listings.clear()
    this.menuService?.dispose()
    this.apiService?.dispose()
    this.processor?.dispose()
    this.isInitialized = false
    logger.debug('NhentaiPlugin 资源已释放')
  }
}


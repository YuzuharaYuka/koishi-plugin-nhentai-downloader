/**
 * 插件对用户可见的固定文案。
 * 统一放在这里，避免同一条提示散落在 handlers/commands/plugin 中。
 */
export const MESSAGES = {
  initializing: '插件正在初始化，请稍候...',
  missingDownloadInput: '请输入要下载的漫画ID或链接。',
  missingInfoInput: '请输入要查看的漫画ID或链接。',
  missingSearchInput: '请输入搜索关键词或漫画ID。',
  invalidGalleryInput: '输入的ID或链接无效，请检查后重试。',
  invalidSort: (value: string, valid: readonly string[]) =>
    `无效的排序选项: ${value}\n可用值: ${valid.join(', ')}（可简写 today / week / month）`,
  invalidLanguage: (value: string) => `无效的语言选项: ${value}`,
  noResults: (query: string) => `未找到与"${query}"相关的漫画。`,
  searchFailed: '搜索失败，请检查网络连接或稍后重试。',
  loadMoreFailed: '加载更多结果失败，请检查网络连接或稍后重试。',
  noMoreResults: '没有更多结果了。',
  alreadyLastPage: '已经是最后一页了。',
  alreadyFirstPage: '已经是第一页了。',
  operationTimeout: '操作超时，已自动取消。',
  operationCancelled: '操作已取消。',
  invalidSelection: '无效的选择。',
  invalidInputCancelled: '无效输入，操作已取消。',
  promptRetry: (max: number) => `回复 1-${max} 下载，F 下一页，B 上一页，N 退出。`,
  promptExitAfterMisses: (max: number) => `连续输错两次，已退出。回复 1-${max} 选择，或重新搜索。`,
  galleryInfoFailed: (id: string) => `获取画廊 ${id} 信息失败，请检查ID是否正确。`,
  randomIdFailed: '获取随机画廊ID失败，请检查网络连接或稍后重试。',
  randomIdFailedShort: '获取随机画廊ID失败。',
  randomLoading: '正在进行一次天降好运...',
  randomPrompt: '[Y]下载 [F]换一个 [N]退出',
  menuFallback: '菜单生成失败，将使用传统模式显示结果。',
  searchMenuFallback: '菜单生成失败，将使用传统模式显示搜索结果。',
  operationFailed: '操作失败，请稍后重试。',
  downloadPrompt: (id: string) => `是否下载 ID ${id} 的漫画? [Y/N]`,
  downloadCancelled: '已取消下载。',
  noActiveTask: '当前没有进行中的下载。',
  noFailedTask: '没有可重试的失败页（记录保留 30 分钟）。',
  missingCanvasPdf: '生成 PDF 需要 @napi-rs/canvas，但当前加载失败。请在 Koishi 项目目录执行 yarn install 后重启；也可以先用 -z 输出 ZIP。',
  sendFailed: (filename: string, error: string) =>
    `发送「${filename}」失败: ${error}\n文件过大时可能是协议端的单帧上限导致，可以调小 imageCompression 的尺寸后重试。`,
  noPages: '所有图片下载失败。',
}

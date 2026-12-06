import test from 'node:test'
import assert from 'node:assert/strict'
import { TaskStore } from '../src/services/task'
import { ListingStore } from '../src/services/listing'
import { normalizeConfig } from '../src/config'
import { parsePageRange, sanitizeFilename } from '../src/utils'

test('TaskStore 允许不同画廊并行，只取消同一画廊', () => {
  const store = new TaskStore()
  const a = store.start('onebot:g:u', '111', 'pdf', 10)
  const b = store.start('onebot:g:u', '222', 'pdf', 10)
  assert.equal(a.cancelled, false)
  assert.equal(b.cancelled, false)
  assert.notEqual(a.key, b.key)

  const c = store.start('onebot:g:u', '111', 'pdf', 10)
  assert.equal(a.cancelled, true)
  assert.equal(b.cancelled, false)
  assert.equal(c.cancelled, false)

  store.finish(c.key, c)
  assert.equal(store.get('onebot:g:u', '111'), undefined)
  const cancelled = store.cancelScope('onebot:g:u')
  assert.deepEqual(cancelled.map((task) => task.galleryId), ['222'])
  assert.equal(b.cancelled, true)
})

test('ListingStore 按 1 起序号取条目并过期', () => {
  const store = new ListingStore<{ id: number }>(10)
  store.save('k', [{ id: 1 }, { id: 2 }], 1)
  assert.equal(store.pick('k', 2)?.id, 2)
  assert.equal(store.pick('k', 3), undefined)
})

test('parsePageRange 解析/越界/非法输入', () => {
  assert.deepEqual(parsePageRange('1-3,5').indexes, [1, 2, 3, 5])
  assert.match(parsePageRange('abc').error ?? '', /无法解析/)
  assert.match(parsePageRange('1-6000').error ?? '', /过大/)
})

test('sanitizeFilename 清理非法字符并限长', () => {
  const value = sanitizeFilename('a/b:c*?"<>|\n test. ', 'x')
  assert.equal(value.includes('/'), false)
  assert.equal(value.includes('\n'), false)
  assert.equal(sanitizeFilename('x'.repeat(300), 'x').length, 120)
})

test('normalizeConfig 应用 C 批默认值与夹逼', () => {
  const config = normalizeConfig({ downloadConcurrency: 25, downloadTimeout: 5, imageCompression: {}, cache: {} } as any)
  assert.equal(config.downloadConcurrency, 10)
  assert.equal(config.downloadTimeout, 10)
  assert.equal(config.downloadRetries, 2)
  assert.equal(config.maxPages, 300)
  assert.equal(config.imageCompression.maxEdge, 3000)
  assert.equal(config.cache.imageCacheMaxSize, 256)
  assert.equal(config.cache.pdfCacheMaxSize, 256)
  assert.equal(config.apiKey, '')
  assert.equal(config.defaultPassword, '')
})

/**
 * dsh-market-alert — Webhook 推送（task-5）。
 *
 * 引擎产生新告警事件后，Notifier.send(event) 将其 POST 到用户配置的 webhook 地址。
 * 设计原则：推送是「尽力而为」——
 *   - url 为空 / 未启用 → 调用方直接跳过（enabled() 判断）；
 *   - 网络/超时失败 → 仅 logger.warn，绝不向上抛（不影响评估循环与 SSE）；
 *   - 5s 超时，用全局 fetch（Node 24 自带）+ AbortController。
 */

const WEBHOOK_TIMEOUT_MS = 5_000

export class Notifier {
  constructor({ logger = console } = {}) {
    this.logger = logger
  }

  /**
   * 异步推送一条告警事件。payload：{ symbol, name, title, text, at, ruleId }。
   * url 为空直接跳过；失败仅告警不抛出。
   */
  async send(url, event) {
    const target = String(url ?? '').trim()
    if (!target) return false
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS)
    try {
      const response = await fetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(event),
        signal: controller.signal,
      })
      if (!response.ok) {
        this.logger.warn?.(`[market-alert] webhook ${target} responded ${response.status}`)
        return false
      }
      return true
    } catch (error) {
      this.logger.warn?.(`[market-alert] webhook send failed: ${error?.message ?? error}`)
      return false
    } finally {
      clearTimeout(timer)
    }
  }
}

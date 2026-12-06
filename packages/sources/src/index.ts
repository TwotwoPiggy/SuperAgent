export * from './commands.js'
export * from './contract.js'
export * from './registry.js'
export * from './delivery-policy.js'
export * from './clarify-router.js'
export * from './outbox.js'
export * from './github-source.js'
export * from './feishu-source.js'
export * from './local-ide.js'
export * from './local-watch.js'
export * from './webhook-source.js'

import { createFeishuSource } from './feishu-source.js'
import { createGitHubSource } from './github-source.js'
import { createIdeChatSource } from './local-ide.js'
import { createCronSource, createLocalGitSource } from './local-watch.js'
import { createWebhookSource } from './webhook-source.js'
import type { SourceKind } from './contract.js'

export function createBuiltinSources(): SourceKind[] {
  return [
    createIdeChatSource() as unknown as SourceKind,
    createGitHubSource() as unknown as SourceKind,
    createFeishuSource() as unknown as SourceKind,
    createLocalGitSource() as unknown as SourceKind,
    createCronSource() as unknown as SourceKind,
    createWebhookSource() as unknown as SourceKind,
  ]
}

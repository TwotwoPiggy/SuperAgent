# 🗺️ 代码库符号拓扑地图 (Codebase Skeleton Map)
> 自动提取自项目源码 (Token 压缩率 > 95%，含双向拓扑引用与增量指纹缓存)

## 📊 架构拓扑概览
* 📁 **扫描文件**: 80 | **提取符号**: 421 | **拓扑依赖关系**: 0 条
* ⚡ **增量缓存**: 命中 62 / 新解析 18 (性能加速比: 77.5%)

---

## 🌟 核心枢纽架构骨架 (Top Hubs)
> 包含核心基类、关键接口与高频依赖中枢；微观文件细节请用 `sansheng map --focus <file>` 按需索取。



---

## 📂 模块分层目录与叶子清单 (Compact Catalog)

### 📦 `packages` (72 个文件)
* `packages/adapter-dsh/src/index.ts` (导出: name, inject...)
* `packages/adapters-ide/src/ecosystem.ts`
* `packages/adapters-ide/src/index.ts`
* `packages/adapters-ide/src/installer.ts` (导出: TargetHarness, InstallMcpRole...)
* `packages/adapters-ide/src/templates.ts` (导出: ANTIGRAVITY_ROUTER_SKILL, ANTIGRAVITY_WORKER_SKILL...)
* *... 以及该目录下其余 67 个文件 (运行 `sansheng map --focus <file>` 查看详情)*

### 🧪 测试套件 (Tests)
* 共收敛 8 个测试文件 (含单测、集成测试)，已自动折叠，不占用架构上下文。

---
> 💡 **按需索取提示**：全库索引结构已保存至 `.sansheng/codebase_index.json`。
> • 查看指定模块精准切片：`sansheng map --focus <path/to/file>` (~400 Token)
> • 查看全量平铺骨架地图：`sansheng map --full`

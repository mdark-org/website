# Session Handoff — mdark agentic RAG chat

## 目标
mdark.org（TanStack Start + Cloudflare Workers + Hyperdrive/Supabase PostgreSQL + PGroonga + pgvector + AI SDK v7）的文档站上，docs.$ 里的 @fumadocs/ai-chat 面板是唯一聊天入口，其后端是 /api/chat。目标是把这条 agent 做成效果与安全性都接近 btnews-agent（https://bedtime.blog，源码在 /tmp/btnews-agent）的通用 Agent，但不引入 btnews 固定 LangGraph 管线带来的延迟开销。用户关注的判断标准是“换话题、追问、回指上一轮来源”时是否像通用 Agent，而不是只会单轮问答。

## 已验证结论
在真实面板会话上做过三问对照实验，最后一问是 back-reference（“把你上一轮引用的第3条来源的原文，逐段摘录给我看看”），同一会话分别用四种历史形态重放：
- FULL：保留完整 tool parts，payload 140KB，模型 0 次检索，直接复述旧证据并谎称“本轮编号”，违反自己的规则，危险。
- STRIP：剥掉 tool parts，5.5KB，模型重新检索 2 次，发现上一轮并没引用第 3 条，于是反问用户要编号，正确但把活推给用户。
- LEDGER：保留 tool parts 但删除 content，只留标题链接，9.4KB，模型误判“工具只返回标题”，效果最差，排除。
- TEXT-LEDGER：答案文本后附 `[n] 标题 › heading url` 引用清单，10.2KB，模型重新检索到「案件梳理」并逐段摘录，效果最佳。
btnews 对同场景的 back-reference 也只是拒绝并解释，不比我们强。结论：真正差距是历史里没有 `[n]→URL` 映射、prompt 缺回指规则，不是架构问题。

btnews 管线里值得引入的只有三件：generation prompt 的答案纪律（每条相关检索段落必须贡献、无关段落完全沉默、引用放在句内标点前、历史是上下文不是证据）、服务端生成的 citation ledger、与答案同一次完成的 followups（`<<<FOLLOWUPS>>>` 分隔符）。condense / route / query_rewrite / grading 都是固定管线的产物，对 tool-loop 架构是净负担（额外 LLM 调用换边际收益），可用 prompt 规则替代。

## 被否决的方案
Session 化方向被认可（客户端只对 session 追问、会话存 DB、7 天有效），但上一版具体设计被用户否决：用全局 cookie mdark_chat 单例存会话 id，请求体再带 newSession:boolean。用户的原话是“我换页面，起新话题不应该用新会话吗？何意味？”——换页面、开新话题应自然成为新会话，不能靠一个布尔开关和全局单例 cookie。新的会话语义尚未讨论，用户要求只写 handoff，代码一律未动。

## 工作区状态（全部未提交，main 分支）
- fuma/src/lib/agent/{chat,tools,models,message}.ts：系统提示词 INSTRUCTIONS 六条、streamText 单 tool loop、MAX_STEPS=5、prepareStep（step0 只给 search、末步禁工具）、convertDataPart 把 data-client 转「当前页面」。tools 里维护每轮 `[n]` 计数器与 URL 去重，编号只在轮内有效，是回指歧义根源。
- fuma/src/api/routes/chat.ts：Hono 路由 POST /chat，取 SyncRunRepo.getHead()，无发布内容返回 503。
- fuma/src/lib/ai-chat.tsx、components/ai-layout.tsx、provider.tsx、docs.$.tsx、global.css：面板集成，已做 dev SSR 与浏览器 e2e 验证（流式答案、引用折叠匹配编号）。
- packages/source/src/search/retrieve.ts：混合检索，HNSW 向量 100 候选 + PGroonga 关键词 50 候选 + RRF(k=60)，1200 字内容窗口，相似度地板 0.4；另有 embed.ts、pg-index.ts、sync/chunks.ts、schema/pg/vector.ts。
- 迁移目录 fuma/drizzle/pg/migrations/20261205033223_plain_blockbuster/ 已生成但未执行 migrate:pg，数据库状态未变。
- 实验脚本与产物在 /tmp：live_body.json（真实面板三消息含 tool parts）、compare4/5/6.py、backref_FULL/COMPACT/STRIP/LEDGER/TEXTLEDGER.txt、repro_*.txt。
- 环境：dev server 可能仍在 :3000（pnpm dev in fuma）；Chrome 独立实例在 9333（browser-open + cdp CLI）。

## 风险与未完成
- 迁移未应用，CI 缺 CHAT_API_KEY / EMBEDDING_API_KEY 配置，生产未部署。
- 用户对“为形式而设计”的方案零容忍：任何 session/安全设计必须先讲清会话边界的自然语义，再谈存储。
- followups 与严格 gate（防 LLM 被逆向利用）此前讨论过但未实施，仍待确认。

## 下一步
1. 先对齐会话语义：会话由“新对话、换页面、话题切换”中的哪些自然切分，标识如何携带，再谈存储表结构与过期。
2. 确认后按 TDD 实现：chat_sessions schema、服务端构造 ModelMessage（历史只用答案 + citation ledger 纯文本，绝不回放 tool parts）、data-citations / data-followups part、prompt 增补回指规则与答案纪律。
3. 回归用例：三轮回指（期望复现 TEXT-LEDGER 行为）、正常追问、越界问题、问候、regenerate、会话过期。

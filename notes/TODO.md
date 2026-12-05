# TODO

> 由 `pact todo` 生成，勿手改。按 diff 组织：每块只列差异行（+ 新 / - 旧），实现后 `pact todo --done <块ID>` 标记完成。已删除的块用 `pact todo --clean <块ID>` 清理记录。共 3 项待办。

## 新增：[验收（2026-11-01 已验，验证脚本 [dbworker-verify.ts](apps/backend/test/dbworker-verify.ts)，跑法：`TSFS_DB_WORKER_FILE=$PWD/dist/Context/dbWorker/workerEntry.mjs pnpm tsx test/dbworker-verify.ts`）](数据库Worker线程化.md)

- 块 ID: `数据库Worker线程化.md#db-worker-acceptance`

```diff
+ - [x] 主线程事件循环：同步慢查询基线冻结 ~430ms → worker 化后 0ms（10 路并发）
+ - [x] 交互式事务 commit/rollback 正常；并发事务（2 提交 + 1 回滚交错）原子性正确
+ - [x] 事务看门狗 5s 超时自动回滚，不悬挂，后续客户端可用
+ - [x] 20 路并发写全部成功且计数一致
+ - [x] 错误跨线程序列化保真（与直连对照：ORMError + message 完全一致，P2004 时 code/meta 机制就位）
+ - [ ] 生产链路（鉴权 P2004 → 403 映射、诊断时间线 sqlEvents/driverSql 自洽）待线上验证
+
+ ### 重要语义（验证中发现）
+
+ - 同一客户端在交互式事务挂起期间，其他操作会被排队（单连接事务语义，与 Prisma 一致）：**事务回调内严禁 await 非 tx 的 db 操作**，否则死锁，由 5s 看门狗强制回滚救回。现有 4 处生产事务（dbQueue/accountApi/paymentApi/tokenPackageApi）均只用 tx，无风险
+ - worker 不可 `unref()`（曾导致脚本场景静默退出）
```

## 用户修改：[effect.tagged-errors](effect-v4-精致化改造.md)

- 块 ID: `effect-v4-精致化改造.md#effect.tagged-errors`

```diff
- 实现见 [error.ts](apps/backend/src/util/error.ts)、[server/index.ts](apps/backend/src/server/index.ts)、[GroupEntryService.ts](apps/backend/src/services/GroupEntryService.ts)、[TokenPackageService.ts](apps/backend/src/services/TokenPackageService.ts)。op 字段已按决策移除，序列化契约改为 `kind: _tag`（MsgError/LogoutError/ToLoginError 三个 Tag），前端消费见 [api.ts](apps/website-frontend/src/api.ts)
+ 实现见 [error.ts](apps/backend/src/util/error.ts)、[server/index.ts](apps/backend/src/server/index.ts)、[GroupEntryService.ts](apps/backend/src/services/GroupEntryService.ts)、[TokenPackageService.ts](apps/backend/src/services/TokenPackageService.ts)。op 字段已按决策移除，序列化契约改为 `kind: _tag`（MsgError/LogoutError/ToLoginError 三个 Tag），前端消费见 [api.ts](apps/website-frontend/src/api.ts)。路由收尾 `runEffect` 已改为直接抛出（由 Fastify 回 500，微信侧 500 触发重试），不再吞错降级，见 [wechat.ts](apps/backend/src/server/wechat.ts)、[groupEntry.ts](apps/backend/src/server/groupEntry.ts)；OAuth / AI 服务的 JSON 解析统一走 `tryOrFail` 或 `tryPromise({ try, catch })`，失败进 E 通道而非 defect
```

## 用户修改：[全局口令验证封禁可被恶意触发，DoS 全站口令登录](安全审查.md)

- 块 ID: `安全审查.md#sec.global-verify-ban-dos`

```diff
- [PasscodeService.ts](apps/backend/src/services/PasscodeService.ts) `verify` 的 `globalKey = 'verify:global'` 失败 10 次/10 分钟即封禁**所有人**的微信口令登录 5 分钟。攻击者向公众号随意发 10 个错误 code 即可周期性拒绝全部用户口令登录。单身份封禁是必要的，全局封禁把可用性交给了攻击者。
+ > [PasscodeService.ts](apps/backend/src/services/PasscodeService.ts) `verify` 的 `globalKey = 'verify:global'` 失败 10 次/10 分钟即封禁**所有人**的微信口令登录 5 分钟。攻击者向公众号随意发 10 个错误 code 即可周期性拒绝全部用户口令登录。单身份封禁是必要的，全局封禁把可用性交给了攻击者。
+ ### 验收
+ - 攻击者无法通过少量失败请求阻塞其他正常用户的口令验证
```

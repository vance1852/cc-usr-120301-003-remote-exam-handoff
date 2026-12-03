# 远程问诊设备接入与会话交接（本地可运行）

面向远程视频问诊的本地领域引擎：让**患者端采集、实时观测与医生接诊保持可核对的关系**，
并支持 AI 健康助手 → 真人医生、医生 → 医生之间的责任交接。纯 Node.js 实现，零第三方运行依赖。

## 解决的问题

- 视频、音频、外设各有独立采集时钟、设备身份与质量状态，引擎只按**对齐后的采集时间**关联，
  弱网补传的片段不会因为晚到就被错配，系统**从不使用到达时间伪装同步**。
- 外设换机、重新配对、患者重新开始展示都会形成新的**观测范围（scope）**，材料不允许跨范围关联。
- 医生看到的材料被组织成可核对的**观测组合（bundle）**：哪些能一起解释、哪些只是背景、
  哪些模态质量不足。画面清晰不会让同时刻质量降级的血氧变可信。
- 复测请求与患者动作有明确去向；网络短暂中断后，已有合格补传材料只需医生确认，
  **不要求患者无条件重做全部检查**。
- 交接中到达的高风险读数可以打断尚未完成的处置；此前的说明原文保留、标记复核，责任边界不消失。
- 接手医生拿到的每份材料都标注来源：自己的亲历观察 vs 前序人员的二手摘要。

## 运行

```bash
node --version        # 需要 Node >= 20
npm test              # 33 个内置测试（node:test，零依赖）
npm run check         # 校验 fixtures/scenario.json 的消息契约
npm run demo          # 完整故事线演示（弱网、复测、交接打断、换机、审计）
npm run server        # 本地 HTTP 服务，默认 127.0.0.1:8123
```

## 目录结构

```
src/
  domain/
    clock.mjs            虚拟时钟与设备时钟注册（偏移/漂移/不确定度对齐）
    session.mjs          会话聚合根：全部命令与不可变事件审计
    correlation.mjs     关联引擎：观测范围、bundle、singleton、背景/排除材料
    handoff.mjs          交接简报：可依赖组合、待办、结论边界、可确认/必须重查
    event-log.mjs        深冻结的追加式事件日志
    risk-rules.mjs       本地合成的高风险阈值（只标记，不诊断）
    session-store.mjs    多会话内存仓库（跨问诊查询）
    errors.mjs / ids.mjs
  simulator/
    local-stream-simulator.mjs  可复用本地流模拟：独立时钟、弱网暂存补传、丢包、换机
  adapters/
    fixture-replay.mjs   把既有 fixtures 消息契约回放进会话引擎
  cli/
    http-server.mjs      内置 http 模块的本地 JSON 服务
    commands.mjs         HTTP 命令白名单与参数适配
    demo.mjs             端到端演示
test/                    node:test 测试套件
```

## 核心模型

### 1. 双时间线与设备时钟

每条材料同时保存：

| 字段 | 含义 |
| --- | --- |
| `observedAtMs` | 设备声明的**采集时间**（设备时钟），关联判断只允许用它 |
| `receivedAtMs` | 入口**到达时间**，只描述传输事实 |
| `window` | 采集时间经时钟对齐（偏移+漂移+不确定度）后的参考区间 |
| `buffered` | 弱网暂存补传标记，含延迟与断网 id |

设备时钟在配对时登记 `offsetMs / driftPpm / uncertaintyMs`。缺少 `observedAt` 的消息
会被领域层直接拒绝（错误码 `VALIDATION_ERROR`），服务端没有任何用 `receivedAt` 顶替的路径。

### 2. 观测范围（scope）与观测组合（bundle）

- 配对/换机（`device_repaired`、`device_replaced`）与患者发起展示（`patient_presenting`）都会开启新 scope；
- 关联只在同一 scope 内，依据对齐窗口是否重叠（并查集求连通分量）；
- `tight`：组合内两两窗口在严格容差内重叠 → 可一起解释；`loose`：时间接近需谨慎；
- `singleton`：无法证明与任何材料同时采集，不能支撑跨模态结论；
- 质量分级 `good / degraded / unusable`，医生还可显式标记 `usable / background / exclude`；
  degraded 材料可进组合但该模态标记**不可信**，unusable 与 exclude 不进任何组合。

### 3. 复测请求的生命周期

`requested → in_progress → fulfilled | canceled`

- 新采集的合格读数会自动挂接为**候选**（请求之前的旧读数不能充数；触发高风险告警的读数
  不能充当自己的复测候选），但只有医生 `fulfillRetest` 才算闭环；
- 交接时未完成请求的责任自动转移给接手医生，历史在 `history` 中留痕；
- 弱网恢复后若已有合格候选，交接简报直接建议"医生确认即可，无需患者无条件重做"。

### 4. 交接简报（`buildHandoverBrief`）

接手医生一次查回：

- `dependableObservationBundles`：当前可一起采信的组合（所有模态可信且 tight）；
- `pendingActions`：仍待完成的动作、当前责任医生、候选材料与处理建议；
- `priorConclusions`：前序说明，逐条标注 `self_recorded` 或 `secondhand_summary`，
  被新高风险读数影响的说明 `superseded=true` 但原文保留；
- `confirmable` / `mustRecheck`：接手方可以确认、或必须重查的材料及原因；
- `openHighRiskAlerts`：未处理的高风险告警，标注是否在交接过程中到达。

### 5. 不可变审计

所有命令产生追加事件并深冻结；更正只能通过新事件表达
（`materialMarked`、`observationConfirmed`、`dispositionFlaggedForReview` 等），
`GET /sessions/:id/audit` 可导出完整审计链。

## HTTP 接口（仅监听 127.0.0.1）

```bash
# 建会话
curl -s -X POST localhost:8123/sessions -d '{"sessionId":"s1","startMs":1000}'

# 任意命令（白名单见 src/cli/commands.mjs）
curl -s -X POST localhost:8123/sessions/s1/commands \
  -H 'content-type: application/json' \
  -d '{"command":"pairDevice","args":{"deviceId":"ox","kind":"pulse_oximeter","actorId":"p",
       "clock":{"pairedAtRef":1000,"uncertaintyMs":100}}}'

curl -s -X POST localhost:8123/sessions/s1/commands \
  -H 'content-type: application/json' \
  -d '{"command":"ingest","args":{"envelopeId":"e1","messageId":"m1","deviceId":"ox",
       "operation":"device_reading","reportedBy":"p","observedAt":1500,"receivedAt":1600,
       "payload":{"metric":"spo2","value":95}}}'

curl localhost:8123/sessions          # 会话列表
curl localhost:8123/sessions/s1/view  # 当前状态视图
curl localhost:8123/sessions/s1/brief # 交接简报
curl localhost:8123/sessions/s1/audit # 审计事件链
```

错误码：`VALIDATION_ERROR`(422)、`STATE_ERROR`(422)、`EPOCH_MISMATCH`(409)。

## 与既有合成资料的关系

`fixtures/scenario.json` 与 `docs/message-contract.md` 保持不变并继续通过契约校验。
`src/adapters/fixture-replay.mjs` 把其中的消息封装（`observedAt/receivedAt`、`deviceEpoch`、
`messageId` 重传、`qualityHint`）回放进本引擎：`qualityHint=review` 映射为 degraded，
延迟超过 60 秒的消息自动带缓冲标记，`repeat_requested / handoff_noted` 映射为复测与交接事件。
所有人员、设备、时间与健康数值均为本地合成，不含真实个人健康信息，也不连接任何外部服务。

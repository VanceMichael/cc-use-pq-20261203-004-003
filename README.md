# 上门维修服务台账

这是一套面向维修网点的后台服务。客户可以确认含总价的报价、查询预约、核对施工凭据和发起售后。网点安排班次与用料，技师登记施工，财务记录实际收款和退款，审核员处理质保与收费异议。

## 运行

需要 Node.js 22.13 或以上版本。准备锁定的开发依赖后，可运行：

```sh
npm run build
npm test
npm run acceptance
npm start -- ./repairs.sqlite 3030
```

验收命令启动本机临时 HTTP 服务，从报价办到退款。示例使用合成客户、地点和凭证摘要，退出后不保留数据。正式服务使用传入路径上的 SQLite 数据库，默认仅绑定回环网络。账务操作登记已有的收、退款凭单，不调用支付机构。

业务请求头由可信任的本机调用端提供。接入网点网关时，网关须根据已认证的身份填写并覆盖下述业务头。服务只在本机监听，网点网关应管理网络入口和认证。报价查询及健康探针无需业务头。

## 接口

写操作集中在 `POST /actions`。请求字段为 `kind`、`token`、`input`，可附带 `expected` 指定读到的台账版本。使用 `X-Repair-Actor` 和 `X-Repair-Role` 表示当前操作者。角色为 `desk`、`customer`、`technician`、`finance` 或 `reviewer`。命令字段及完整校验规则见 `src/http/inputs.ts`。

- 网点可发布价目、开单、发出报价、登记班次和库存，并安排、改动或取消尚未开始的预约。
- 客户可确认或拒绝报价、提出完工异议或确认完工。报价和完工确认均要求传入当时收到的摘要。已有收款与异议不要求重复提交原始施工文件。
- 技师到场后按已确认报价项目登记实作数量和必要凭证，再发出完工单。凭证保存外部文件的摘要、类型和文字说明，网点负责保存文件本体。现场没用到的材料填写零数量，结算时只计实际用量。
- 客户可就已出账的项目发起售后。审核员可记录价格冲减认定或质保复查建议。财务按可收或应退金额登记凭单；质保按原完工账单明细的期限判断。
- `GET /prices/{category}` 查询当前价目。`GET /orders/{id}`、`/orders/{id}/windows`、`/orders/{id}/history` 和 `/orders/{id}/dossier` 查看工单、可约时段、操作历史与完工凭据包。
- `GET /stock/{area}/{code}` 查看实物、预留和流水。`GET /roster/{area}` 查看所选区间的班次和占用。`GET /desk/queue` 查看待处理工单，可选 `stage` 筛选。
- `GET /reports/cash` 按期间查询原始出账、价款冲减、实收和实退。`GET /reports/reconcile` 核对订单、预约、库存、凭证和账单引用。期间和预约窗口均使用以毫秒计的时间戳和左闭右开区间，常用查询参数为 `start` 和 `end`。
- 同一栋楼需要物业统一关一次总阀时，使用联合批次（`joint.*`）：网点先 `joint.create` 登记楼栋、区域类别、物业停水窗口 `start/end`、`minHouseholds` 最少确认户数和 `allocationMethod`（`equal` 按合格户均摊，或 `proportional` 按各户已确认报价总额加权）；批次条款摘要 `termsDigest` 是各户确认共用计法的依据。
- 各户仍按既有流程 `order.open`、`quote.issue`、`quote.confirm` 确认自家入户项目，再由本户客户调用 `joint.join`（传入 `group`、`order` 和批次 `digest`）分别确认共用费用计法。达到最少确认户数且窗口未开始后，网点 `joint.confirm-slot` 才对外确认共用时段；随后 `joint.schedule` 在物业停水窗口内为各户安排互不重叠的入户预约并预留用料（复用班次、工时、库存与技师占用校验）。
- 停水开始前住户 `joint.withdraw` 撤回：该户已排预约取消、用料预留释放、工单恢复可约，系统同时重新计算剩余住户在原窗口开工的可行性（户数门槛、班次窗口、库存）并随回执与批次评估留痕；不足门槛时网点可 `joint.cancel` 整批取消并释放全部预约。
- `joint.start` 在实际停水时刻登记并冻结合格参与户名册（报价已确认、入户预约与用料齐备且落在停水窗口内）。此后退出的住户状态记为 `withdrawn-after-start`：冻结名册、公共承诺与分摊不变，只取消其尚未开始的入户预约；该户仍可经 `GET /joints/{id}` 或本人工单凭据包查到当时参加的公共段记录与证据。
- 公共段只交付一次：技师/网点 `joint.common.record` 登记唯一公共段（范围、一笔真实 `costCents`、摘要与凭证），网点 `joint.common.sign` 按记录摘要签收；签收时按停水开始时的冻结名册和约定计法用最大余数法分摊，各行整数分合计严格等于公共成本，并为每户生成独立的公共分摊账单（账单号 `jc-…`，带 `joint.kind="common-share"` 标记）。`joint.bill` 可按批次或单户补登/核对分摊账单。
- 各户随后仍走 `visit.begin`、`evidence.record`、`work.log`、`work.send`、`work.confirm` 单独确认自家施工与私有账单；公共段签收不依赖任何一户的完工或异议。某户入户项目的售后异议只暂缓其自家账单对应明细，不影响公共分摊账单收款，也不要求其他户重复签收公共段或等待该户结账。
- `GET /joints` 列出联合批次（客户只返回本人参加的批次视图，技师仅返回其参与的批次，网点/财务/审核员返回汇总）；`GET /joints/{id}` 返回批次全量（员工角色）或本户视图（客户，仅含公共段证据、分摊表与本户状态，不含其他住户工单细节）；`GET /joints/{id}/history` 返回该批次审计流水。`GET /orders/{id}/dossier` 对联合户额外附 `joint` 段（公共段记录、允许查阅的公共凭证、本户分摊额与公共账单号）。`GET /reports/reconcile` 额外核对批次条款摘要、冻结名册、分摊合计等于公共成本、公共账单与退出释放等不变量。
- 兼容别名：`group.create/join/confirm(-slot)/schedule/start/common.record/common.sign/withdraw/cancel/assess/bill` 以及 `joint.open/enroll/confirm/slot-confirm/begin/sign-common/allocate` 等命名会归一到上述规范动作，`GET /groups` 与 `/groups/{id}` 是 `/joints` 的路由别名；别名字段支持 `groupId/orderId/visitId/shiftId/minCount/method` 与嵌套 `window:{start,end}` 等写法。

同一角色和操作者重试写请求时，沿用同一个 `token` 与输入会读回原回执，改变动作或输入会被拒绝。报价、预约预留、账务写操作和审计记录在同一事务内落盘。账单使用整数分和独立凭单，已出原账单由冲减额和实际退款解释后续变化。

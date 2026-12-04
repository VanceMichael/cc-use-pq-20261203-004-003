import { fingerprint, intersects, requireRule, total } from "../domain/shared.js";
import type { State } from "../persistence/state.js";
import type { Order } from "../intake/orders.js";
import type { Visit } from "../dispatch/calendar.js";
import { stockBalance } from "../dispatch/materials.js";
import type { Invoice } from "../settlement/invoice.js";
import { commonInvoiceId } from "../joint/group.js";
import type { JointGroup } from "../joint/group.js";

export interface Finding {
  code: string;
  subject: string;
  message: string;
}

function finding(out: Finding[], ok: unknown, code: string, subject: string, message: string): void {
  if (!ok) {
    out.push({ code, subject, message });
  }
}

function checkOrder(state: State, order: Order, out: Finding[]): void {
  const quote = order.acceptedQuote ? state.quotes[order.acceptedQuote] : undefined;
  const visit = order.liveVisit ? state.calendar.visits[order.liveVisit] : undefined;
  if (order.acceptedQuote) {
    finding(out, quote?.accepted && quote.orderId === order.id,
      "ORDER_QUOTE", order.id, "工单确认报价缺失或属于另一工单");
  }
  if (order.liveVisit) {
    finding(out, visit && visit.orderId === order.id && visit.status !== "cancelled",
      "ORDER_VISIT", order.id, "工单预约缺失或已取消");
    finding(out, visit?.quoteId === quote?.id, "ORDER_TERMS", order.id, "预约引用的报价不同");
  }
  if (order.outcome === "completed") {
    finding(out, order.invoice && state.invoices[order.invoice]?.orderId === order.id
      && visit?.status === "finished", "COMPLETION", order.id, "完结工单缺少已完工预约或账单");
  }
  if (order.outcome === "cancelled") {
    finding(out, !order.liveVisit && !order.invoice, "CANCELLATION", order.id, "已取消工单仍有预约或账单");
  }
}

function checkVisit(state: State, visit: Visit, out: Finding[]): void {
  const { id } = visit;
  const quote = state.quotes[visit.quoteId];
  const shift = state.calendar.shifts[visit.shift];
  const order = state.orders[visit.orderId];
  const hold = state.warehouse.holds[id];
  finding(out, order && quote?.orderId === order.id, "VISIT_SOURCE", id, "预约未关联到本工单的报价");
  finding(out, shift?.employee === visit.employee && visit.start >= shift.start && visit.end <= shift.end
    && shift.area === order?.location.area && shift.categories.includes(order.category),
    "VISIT_SHIFT", id, "预约超出了技师班次承诺");
  const wanted = visit.status === "finished" ? "consumed" : visit.status === "cancelled" ? "released" : "held";
  finding(out, hold?.state === wanted && hold.quoteId === visit.quoteId, "VISIT_STOCK", id, "预约与库存预留状态不同步");
  if (hold && quote) {
    const requested = quote.lines.filter(x => x.price.kind === "part");
    finding(out, hold.items.length === requested.length && hold.items.every(item =>
      requested.some(q => q.price.code === item.code && q.quantity === item.quantity)),
    "HOLD_TERMS", id, "库存预留未覆盖报价材料与数量");
  }
  const versions = state.field.completion[id] ?? [];
  for (const [index, version] of versions.entries()) {
    const { visitId, quoteId, lines, sent } = version;
    finding(out, version.digest === fingerprint({ visitId, quoteId, lines, sent }),
      "COMPLETION_DIGEST", id, "完工确认单摘要与历史明细不一致");
    finding(out, visitId === id && quoteId === visit.quoteId,
      "COMPLETION_SCOPE", id, "完工单引用错了报价或预约");
    if (index < versions.length - 1) {
      finding(out, !version.accepted && version.objections.length > 0,
        "COMPLETION_HISTORY", id, "上一份完工确认单未被提出异议就已被替换");
    }
    for (const line of lines) {
      finding(out, line.evidenceIds.every(key => state.evidence[key]?.visitId === id &&
        state.evidence[key]?.lineId === line.lineId), "COMPLETION_EVIDENCE", id, "完工明细引用了其他工作凭证");
    }
  }
  if (visit.status === "finished") {
    const latest = versions.at(-1);
    finding(out, latest?.accepted, "FINISHED_CONSENT", id, "完工预约没有客户确认记录");
    finding(out, hold && latest && hold.items.every(item =>
      latest.lines.find(line => line.lineId === item.code)?.quantity === item.used),
    "HOLD_ACTUAL", id, "扣减材料的数量与客户确认的施工数量不同");
  }
}

function checkOverlap(visits: Visit[], out: Finding[]): void {
  const byEmployee = new Map<string, Visit[]>();
  for (const visit of visits) {
    if (visit.status === "cancelled") {
      continue;
    }
    const rows = byEmployee.get(visit.employee) ?? [];
    rows.push(visit);
    byEmployee.set(visit.employee, rows);
  }
  for (const rows of byEmployee.values()) {
    rows.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    let prior: Visit | undefined;
    for (const next of rows) {
      if (prior) {
        finding(out, !intersects(prior.start, prior.end, next.start, next.end),
          "VISIT_OVERLAP", next.id, "技师预约与 " + prior.id + " 冲突");
      }
      if (!prior || next.end > prior.end) {
        prior = next;
      }
    }
  }
}

function checkWarehouse(state: State, out: Finding[]): void {
  const prefix = new Map<string, number>();
  const make = (area: string, code: string) => area + ":" + code;
  for (const movement of state.warehouse.movements) {
    const key = make(movement.area, movement.code);
    const after = (prefix.get(key) ?? 0) + movement.amount;
    finding(out, after === movement.after && after >= 0,
      "STOCK_MOVEMENT", movement.code, "库存流水的余额无法复算");
    prefix.set(key, after);
  }
  for (const row of Object.values(state.warehouse.counts)) {
    const current = stockBalance(state.warehouse, row.area, row.code);
    finding(out, current.onHand === prefix.get(make(row.area, row.code)),
      "STOCK_BALANCE", row.code, "库存当前余额与流水末项不同");
    finding(out, current.available >= 0, "STOCK_OVERSOLD", row.code, "有效预留超过实物库存");
  }
}

function checkInvoice(state: State, invoice: Invoice, seen: Set<string>, out: Finding[]): void {
  const { id, lines, credits, refunds, payments, originalCents } = invoice;
  const order = state.orders[invoice.orderId];
  const joint = invoice.joint?.kind === "common-share" ? state.joints[invoice.joint.group] : undefined;
  if (invoice.joint) {
    const row = joint?.allocation?.rows.find(item => item.orderId === invoice.orderId);
    finding(out, Boolean(joint && row && invoice.joint!.allocationDigest === joint.allocation?.digest),
      "JOINT_BILL_SOURCE", id, "公共分摊账单无法回溯到停水开始时的冻结名册分摊");
  } else {
    const versions = order?.liveVisit ? state.field.completion[order.liveVisit] ?? [] : [];
    const completed = versions.find(x => x.digest === invoice.completionDigest);
    finding(out, completed?.accepted && completed.quoteId === invoice.quoteId,
      "BILL_SOURCE", id, "账单无法回溯到同一报价的已确认完工记录");
  }
  finding(out, originalCents === total(lines.map(line => line.cents)), "BILL_TOTAL", id, "账单原始合计不符");
  for (const line of lines) {
    if (invoice.joint) {
      const row = joint?.allocation?.rows.find(item => item.orderId === invoice.orderId);
      finding(out, line.id === "common-share" && line.units === 1 && row !== undefined &&
        line.cents === row.cents && line.centsPerUnit === row.cents && line.cents === line.centsPerUnit * line.units,
        "JOINT_BILL_TERMS", id, "公共分摊明细偏离冻结名册的分摊金额");
      finding(out, total(credits.filter(credit => credit.lineId === line.id).map(credit => credit.cents)) <= line.cents,
        "BILL_CREDIT", id, "项目冲减超过原始金额");
      continue;
    }
    const quoteLine = state.quotes[invoice.quoteId]?.lines.find(x => x.id === line.id);
    const actual = order?.liveVisit ? state.field.completion[order.liveVisit]?.find(x => x.digest === invoice.completionDigest)?.lines.find(x => x.lineId === line.id) : undefined;
    finding(out, quoteLine?.price.cents === line.centsPerUnit && actual?.quantity === line.units &&
      line.cents === line.centsPerUnit * line.units, "BILL_TERMS", id, "账单明细偏离确认单价或数量");
    finding(out, total(credits.filter(credit => credit.lineId === line.id).map(credit => credit.cents)) <= line.cents,
      "BILL_CREDIT", id, "项目冲减超过原始金额");
  }
  for (const credit of credits) {
    const resolution = state.claims[credit.disputeId];
    finding(out, resolution?.resolved && resolution.assessment?.cents === credit.cents &&
      resolution.invoiceId === id && resolution.lineId === credit.lineId,
    "CREDIT_CAUSE", id, "冲减未对应同一账单项目的已结案认定");
  }
  for (const item of [...payments, ...refunds]) {
    finding(out, !seen.has(item.id), "RECEIPT_DUPLICATE", id, "收退款凭单被多次使用");
    seen.add(item.id);
  }
  finding(out, total(refunds.map(x => x.cents)) <= total(payments.map(x => x.cents)),
    "REFUND_CASH", id, "累计实退超过实际收款");
}

function checkJoint(state: State, group: JointGroup, out: Finding[]): void {
  const { id } = group;
  const terms = {
    id, building: group.building, area: group.area, category: group.category,
    start: group.property.start, end: group.property.end,
    minHouseholds: group.minHouseholds, allocationMethod: group.allocationMethod,
  };
  finding(out, group.termsDigest === fingerprint({ scope: "joint-terms", ...terms }),
    "JOINT_TERMS", id, "联合批次条款摘要无法复算");
  const members = Object.values(group.members);
  for (const member of members) {
    const order = state.orders[member.orderId];
    finding(out, member.orderId === Object.keys(group.members).find(key => group.members[key] === member),
      "JOINT_MEMBER_KEY", id, "参与户键与工单号不一致");
    finding(out, Boolean(order) && order?.customer === member.customer &&
      order?.location.area === group.area && order?.category === group.category,
      "JOINT_MEMBER_SCOPE", member.orderId, "联合参与户工单不存在或不属于该楼栋区域/类别");
    finding(out, Boolean(state.quotes[member.quoteId]?.accepted),
      "JOINT_QUOTE", member.orderId, "联合参与户缺少已确认的入户报价");
    if (member.visitId) {
      const visit = state.calendar.visits[member.visitId];
      finding(out, Boolean(visit) && visit?.orderId === member.orderId,
        "JOINT_VISIT", member.orderId, "联合户入户预约缺失或不属于该工单");
      if (visit && visit.status !== "cancelled") {
        finding(out, visit.start >= group.property.start && visit.end <= group.property.end,
          "JOINT_VISIT_WINDOW", member.orderId, "联合户入户时段超出物业停水窗口");
      }
    }
    if (member.status === "withdrawn-before-start" || member.status === "group-cancelled") {
      const visit = member.visitId ? state.calendar.visits[member.visitId] : undefined;
      finding(out, !visit || visit.status === "cancelled",
        "JOINT_WITHDRAW_RELEASE", member.orderId, "停水前退出的住户仍保留未取消的入户预约");
    }
  }
  if (group.status !== "collecting" && group.status !== "cancelled") {
    finding(out, Boolean(group.confirmedSlot) && group.confirmedSlot!.confirmedCount >= group.minHouseholds,
      "JOINT_GATE", id, "共用时段确认记录不满足最少确认户数");
  }
  if (group.started) {
    const roster = group.started.roster;
    finding(out, roster.length > 0 && new Set(roster).size === roster.length,
      "JOINT_ROSTER", id, "停水开始名册为空或重复");
    for (const orderId of roster) {
      const member = group.members[orderId];
      finding(out, Boolean(member) && member!.rosterAt === group.started!.stamp.at &&
        member!.status !== "withdrawn-before-start" && member!.status !== "group-cancelled",
        "JOINT_ROSTER_MEMBER", orderId, "冻结名册包含不合格或已提前退出的住户");
    }
  }
  if (group.common) {
    const common = group.common;
    const digest = fingerprint({
      id: common.id, groupId: common.groupId, scope: common.scope, costCents: common.costCents, note: common.note,
      evidence: common.evidence.map(item => ({ id: item.id, kind: item.kind, sha256: item.sha256, note: item.note })),
    });
    finding(out, common.groupId === id && common.recordDigest === digest,
      "JOINT_COMMON_DIGEST", id, "公共段记录摘要与内容不一致");
    if (common.signed) {
      finding(out, group.status === "signed" && common.signed.at >= common.recorded.at,
        "JOINT_COMMON_SIGN", id, "公共段签收状态或时间不一致");
    }
  }
  const allocation = group.allocation;
  if (allocation) {
    finding(out, Boolean(group.started) && allocation.rows.map(row => row.orderId).join("|") === group.started!.roster.join("|"),
      "JOINT_ALLOC_ROSTER", id, "分摊名册与停水开始时冻结的合格参与户不一致");
    finding(out, allocation.totalCents === total(allocation.rows.map(row => row.cents)) &&
      allocation.totalCents === group.common?.costCents,
      "JOINT_ALLOC_SUM", id, "公共费用分摊合计与唯一真实公共成本不一致");
    const digest = fingerprint({
      method: allocation.method, costCents: allocation.costCents, frozenAt: allocation.frozenAt,
      rows: allocation.rows.map(row => ({ orderId: row.orderId, cents: row.cents })),
    });
    finding(out, allocation.digest === digest, "JOINT_ALLOC_DIGEST", id, "分摊方案摘要无法复算");
    for (const row of allocation.rows) {
      const member = group.members[row.orderId];
      finding(out, member?.shareCents === row.cents, "JOINT_SHARE", row.orderId, "参与户记录的分摊金额不一致");
      const invoice = state.invoices[commonInvoiceId(id, row.orderId)];
      finding(out, Boolean(invoice) && invoice!.joint?.group === id &&
        invoice!.originalCents === row.cents && invoice!.lines[0]?.cents === row.cents,
        "JOINT_SHARE_INVOICE", row.orderId, "公共分摊账单缺失或金额不一致");
    }
  } else {
    finding(out, group.status !== "signed" || Boolean(group.common?.signed),
      "JOINT_ALLOC_MISSING", id, "公共段已签收但缺少分摊方案");
  }
}

export function reconcile(state: State): Finding[] {
  const findings: Finding[] = [];
  const orders = Object.values(state.orders);
  const visits = Object.values(state.calendar.visits);
  const receiptIds = new Set<string>();
  for (const order of orders) {
    checkOrder(state, order, findings);
  }
  for (const visit of visits) {
    checkVisit(state, visit, findings);
  }
  checkOverlap(visits, findings);
  checkWarehouse(state, findings);
  for (const invoice of Object.values(state.invoices)) {
    checkInvoice(state, invoice, receiptIds, findings);
  }
  for (const group of Object.values(state.joints)) {
    checkJoint(state, group, findings);
  }
  return findings;
}

export function enforceReconciled(state: State): void {
  const [first] = reconcile(state);
  requireRule(!first, "DATA_INTEGRITY", first ? first.subject + "：" + first.message : "", 500);
}

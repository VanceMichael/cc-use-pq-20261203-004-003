import {
  fingerprint,
  found,
  identifier,
  integer,
  requireRule,
  role,
  RuleError,
  text,
  total,
  validDigest,
} from "../domain/shared.js";
import type { Actor, Stamp } from "../domain/shared.js";
import type { State } from "../persistence/state.js";
import { authorizeCustomer, orderAt, restoreVisitAvailability } from "../intake/orders.js";
import type { Order } from "../intake/orders.js";
import { acceptedQuote } from "../offer/quotes.js";
import { holdParts, releaseParts, stockBalance } from "../dispatch/materials.js";
import { scheduleVisit } from "../dispatch/calendar.js";
import type { Visit, Window } from "../dispatch/calendar.js";
import type { Invoice, InvoiceLine } from "../settlement/invoice.js";

/**
 * 联合上门（同一楼栋、物业只统一关一次总阀）的批次台账。
 *
 * 一个 JointGroup 对应一次物业停水窗口：各户先分别确认自家入户报价与
 * 共用费用计法；达到最少确认户数且窗口有效后才对外确认共用时段；
 * 实际停水开始时冻结合格参与户名册；公共段只记录、签收一次，
 * 公共成本按冻结名册与约定计法精确分摊，并为每户生成独立的公共分摊账单。
 */

export type AllocationMethod = "equal" | "proportional";
export type JointStatus = "collecting" | "confirmed" | "shutoff" | "signed" | "cancelled";
export type MemberStatus =
  | "joined"
  | "withdrawn-before-start"
  | "withdrawn-after-start"
  | "group-cancelled";

export interface JointCreateInput {
  id: string;
  building: string;
  area: string;
  category: string;
  start: number;
  end: number;
  minHouseholds: number;
  allocationMethod: string;
  plannedCostCents?: number;
}
export interface JointJoinInput {
  group: string;
  order: string;
  digest: string;
}
export interface JointGroupKey {
  group: string;
}
export interface JointScheduleInput extends Window {
  group: string;
  order: string;
  id: string;
  shift: string;
}
export interface JointCommonEvidenceInput {
  id: string;
  kind: string;
  sha256: string;
  note: string;
}
export interface JointCommonRecordInput {
  group: string;
  id: string;
  scope: string;
  costCents: number;
  note: string;
  evidence: JointCommonEvidenceInput[];
}
export interface JointSignInput {
  group: string;
  digest: string;
}
export interface JointWithdrawInput {
  group: string;
  order: string;
  reason: string;
}
export interface JointCancelInput {
  group: string;
  reason: string;
}
export interface JointBillInput {
  group: string;
  order?: string;
}

export interface JointCommonEvidence extends JointCommonEvidenceInput {
  recorded: Stamp;
  by: Actor;
}
export interface JointCommonSegment {
  id: string;
  groupId: string;
  scope: string;
  costCents: number;
  note: string;
  evidence: JointCommonEvidence[];
  recorded: Stamp;
  recordDigest: string;
  signed?: Stamp;
  signedBy?: Actor;
}
export interface AllocationRow {
  orderId: string;
  customer: string;
  cents: number;
}
export interface JointAllocation {
  method: AllocationMethod;
  costCents: number;
  frozenAt: number;
  computedAt: number;
  rows: AllocationRow[];
  totalCents: number;
  digest: string;
}
export interface MemberFeasibilityRow {
  orderId: string;
  ok: boolean;
  blockers: string[];
}
export interface Feasibility {
  at: number;
  remaining: number;
  minHouseholds: number;
  countOk: boolean;
  canStartInWindow: boolean;
  blockers: string[];
  members: MemberFeasibilityRow[];
}
export interface JointMember {
  orderId: string;
  customer: string;
  quoteId: string;
  quoteDigest: string;
  quoteTotalCents: number;
  digest: string;
  joined: Stamp;
  status: MemberStatus;
  visitId?: string;
  rosterAt?: number;
  shareCents?: number;
  chargeState?: "pending" | "posted";
  chargeInvoice?: string;
  withdrawn?: { stamp: Stamp; reason: string; phase: "before-start" | "after-start" | "group-cancelled" };
}
export interface JointGroup {
  id: string;
  building: string;
  area: string;
  category: string;
  property: Window;
  minHouseholds: number;
  allocationMethod: AllocationMethod;
  plannedCostCents?: number;
  termsDigest: string;
  status: JointStatus;
  created: Stamp;
  createdBy: Actor;
  confirmedSlot?: { stamp: Stamp; by: Actor; confirmedCount: number; minHouseholds: number; window: Window };
  started?: { stamp: Stamp; roster: string[] };
  common?: JointCommonSegment;
  allocation?: JointAllocation;
  assessments: Feasibility[];
  cancelled?: { stamp: Stamp; by: Actor; reason: string };
  members: Record<string, JointMember>;
}
export type JointBook = Record<string, JointGroup>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAX_WINDOW = 72 * HOUR;
const COMMON_KINDS = ["before", "after", "serial", "worksheet"] as const;

export function normalizeMethod(value: unknown): AllocationMethod {
  const method = text(value, "共用费用计法", 32);
  if (method === "equal" || method === "average" || method === "even" || method === "equal-split") {
    return "equal";
  }
  if (method === "proportional" || method === "ratio" || method === "by-quote" || method === "weighted") {
    return "proportional";
  }
  throw new RuleError("ALLOC_METHOD", "共用费用计法只支持按户均摊或按入户报价比例分摊", 400);
}

export function jointTermsDigest(terms: {
  id: string;
  building: string;
  area: string;
  category: string;
  start: number;
  end: number;
  minHouseholds: number;
  allocationMethod: AllocationMethod;
}): string {
  return fingerprint({ scope: "joint-terms", ...terms });
}

export function commonInvoiceId(groupId: string, orderId: string): string {
  return "jc-" + fingerprint(groupId + "|" + orderId).slice(0, 16);
}

export function jointForOrder(book: JointBook, orderId: string): { group: JointGroup; member: JointMember } | undefined {
  for (const group of Object.values(book)) {
    const member = group.members[orderId];
    if (member) {
      return { group, member };
    }
  }
  return undefined;
}

export function activeMembers(group: JointGroup): JointMember[] {
  return Object.values(group.members).filter(member => member.status === "joined");
}

/** 重新判断剩余住户是否仍能在物业原窗口内开工。 */
export function assessFeasibility(state: State, group: JointGroup, at: number): Feasibility {
  const active = activeMembers(group);
  const rows: MemberFeasibilityRow[] = active.map(member => {
    const blockers: string[] = [];
    const order = state.orders[member.orderId];
    if (!order) {
      return { orderId: member.orderId, ok: false, blockers: ["ORDER_MISSING"] };
    }
    const quote = state.quotes[member.quoteId];
    if (!quote?.accepted || quote.orderId !== order.id) {
      blockers.push("QUOTE_NOT_ACCEPTED");
    }
    const visit = member.visitId ? state.calendar.visits[member.visitId] : undefined;
    if (member.visitId) {
      if (!visit || visit.orderId !== order.id) {
        blockers.push("VISIT_MISSING");
      } else if (visit.status === "cancelled") {
        blockers.push("VISIT_CANCELLED");
      } else if (visit.start < group.property.start || visit.end > group.property.end) {
        blockers.push("WINDOW_OUTSIDE");
      }
    } else {
      const duration = (quote?.durationMinutes ?? 0) * MINUTE;
      const shiftFits = Object.values(state.calendar.shifts).some(shift =>
        shift.area === order.location.area &&
        shift.categories.includes(order.category) &&
        Math.min(shift.end, group.property.end) - Math.max(shift.start, group.property.start) >= duration,
      );
      if (!shiftFits) {
        blockers.push("NO_SHIFT_WINDOW");
      }
      if (quote) {
        for (const line of quote.lines.filter(item => item.price.kind === "part")) {
          const balance = stockBalance(state.warehouse, order.location.area, line.price.code);
          if (balance.available < line.quantity) {
            blockers.push("STOCK_SHORT:" + line.price.code);
          }
        }
      }
    }
    return { orderId: member.orderId, ok: blockers.length === 0, blockers };
  });
  const countOk = active.length >= group.minHouseholds;
  const blockers = [
    ...(countOk ? [] : ["MIN_HOUSEHOLDS"]),
    ...rows.flatMap(row => row.blockers.map(code => row.orderId + ":" + code)),
  ];
  return {
    at,
    remaining: active.length,
    minHouseholds: group.minHouseholds,
    countOk,
    canStartInWindow: countOk && rows.every(row => row.ok),
    blockers,
    members: rows,
  };
}

function cancelMemberVisit(
  state: State,
  member: JointMember,
  order: Order,
  reason: string,
  stamp: Stamp,
): Visit | undefined {
  if (!member.visitId) {
    return undefined;
  }
  const visit = found(state.calendar.visits[member.visitId], "入户预约");
  if (visit.status === "cancelled") {
    return visit;
  }
  requireRule(visit.status === "scheduled", "JOINT_VISIT_STAGE", "该户入户工作已开始或完成，不能随撤回释放");
  restoreVisitAvailability(order, visit.id);
  visit.status = "cancelled";
  visit.cancelled = { stamp, reason };
  releaseParts(state.warehouse, visit, stamp);
  return visit;
}

function cancelAllActiveVisits(state: State, group: JointGroup, reason: string, stamp: Stamp): void {
  for (const member of activeMembers(group)) {
    const order = found(state.orders[member.orderId], "工单");
    if (member.visitId) {
      const visit = state.calendar.visits[member.visitId];
      if (visit && visit.status === "scheduled") {
        cancelMemberVisit(state, member, order, reason, stamp);
      }
    }
    member.status = "group-cancelled";
    member.withdrawn = { stamp, reason, phase: "group-cancelled" };
  }
}

export function createJoint(book: JointBook, input: JointCreateInput, stamp: Stamp): JointGroup {
  role(stamp.by, "desk");
  const id = identifier(input.id, "联合批次号");
  requireRule(!book[id], "JOINT_EXISTS", "联合批次号已使用");
  const building = text(input.building, "楼栋", 200);
  const area = identifier(input.area, "服务区域");
  const category = identifier(input.category, "服务类别");
  integer(input.start, "停水开始时间", 0, 8_640_000_000_000_000);
  integer(input.end, "停水结束时间", 0, 8_640_000_000_000_000);
  requireRule(input.start < input.end, "INTERVAL", "停水窗口结束时间必须晚于开始时间", 400);
  const duration = input.end - input.start;
  requireRule(duration >= MINUTE && duration <= MAX_WINDOW, "JOINT_WINDOW", "停水窗口时长无效", 400);
  requireRule(input.start >= stamp.at, "JOINT_WINDOW_PAST", "物业停水窗口不能从过去开始");
  const minHouseholds = integer(input.minHouseholds, "最少确认户数", 1, 50);
  const allocationMethod = normalizeMethod(input.allocationMethod);
  let plannedCostCents: number | undefined;
  if (input.plannedCostCents !== undefined) {
    plannedCostCents = integer(input.plannedCostCents, "预计公共成本", 1, 10_000_000_000);
  }
  const terms = { id, building, area, category, start: input.start, end: input.end, minHouseholds, allocationMethod };
  const group: JointGroup = {
    id,
    building,
    area,
    category,
    property: { start: input.start, end: input.end },
    minHouseholds,
    allocationMethod,
    plannedCostCents,
    termsDigest: jointTermsDigest(terms),
    status: "collecting",
    created: stamp,
    createdBy: stamp.by,
    assessments: [],
    members: {},
  };
  book[id] = group;
  return group;
}

export function joinJoint(
  book: JointBook,
  orders: State["orders"],
  quotes: State["quotes"],
  input: JointJoinInput,
  stamp: Stamp,
): JointMember {
  role(stamp.by, "customer");
  const group = found(book[identifier(input.group, "联合批次号")], "联合批次");
  requireRule(group.status === "collecting", "JOINT_SLOT_LOCKED", "共用时段已对外确认，不能再加入新住户");
  const order = orderAt(orders, input.order);
  requireRule(
    order.location.area === group.area && order.category === group.category,
    "JOINT_SCOPE",
    "工单区域或服务类别与联合批次不一致",
    400,
  );
  authorizeCustomer(order, stamp.by);
  requireRule(order.outcome === "open", "ORDER_CLOSED", "该工单已结束");
  const quote = acceptedQuote(quotes, order);
  const digest = text(input.digest, "条款摘要", 128);
  requireRule(digest === group.termsDigest, "JOINT_DIGEST", "确认的共用费用计法与批次条款不一致");
  requireRule(!group.members[order.id], "JOINT_MEMBER_EXISTS", "该户已参加本联合批次");
  const member: JointMember = {
    orderId: order.id,
    customer: order.customer,
    quoteId: quote.id,
    quoteDigest: quote.digest,
    quoteTotalCents: quote.totalCents,
    digest,
    joined: stamp,
    status: "joined",
  };
  group.members[order.id] = member;
  return member;
}

export function confirmJointSlot(state: State, input: JointGroupKey, stamp: Stamp): JointGroup {
  role(stamp.by, "desk");
  const group = found(state.joints[identifier(input.group, "联合批次号")], "联合批次");
  requireRule(group.status === "collecting", "JOINT_STAGE", "只有收集中的批次可以确认共用时段");
  requireRule(stamp.at < group.property.start, "JOINT_SLOT_TIME", "停水窗口已经开始，不能再对外确认共用时段");
  const count = activeMembers(group).length;
  requireRule(count >= group.minHouseholds, "JOINT_GATE",
    "已确认户数 " + count + " 未达到最少确认户数 " + group.minHouseholds);
  group.status = "confirmed";
  group.confirmedSlot = {
    stamp,
    by: stamp.by,
    confirmedCount: count,
    minHouseholds: group.minHouseholds,
    window: { ...group.property },
  };
  group.assessments.push(assessFeasibility(state, group, stamp.at));
  return group;
}

export function scheduleJointVisit(state: State, input: JointScheduleInput, stamp: Stamp): Visit {
  role(stamp.by, "desk");
  const group = found(state.joints[identifier(input.group, "联合批次号")], "联合批次");
  const member = found(group.members[identifier(input.order, "工单号")], "联合参与户");
  requireRule(member.status === "joined", "JOINT_MEMBER_STAGE", "该户已退出联合批次，不能再安排联合入户");
  requireRule(group.status === "confirmed" || group.status === "shutoff",
    "JOINT_SLOT_NOT_CONFIRMED", "共用时段尚未对外确认，不能安排入户工作");
  const window: Window = { start: input.start, end: input.end };
  requireRule(
    window.start >= group.property.start && window.end <= group.property.end,
    "JOINT_WINDOW_CONTAIN",
    "各户入户时段必须落在物业停水窗口内",
    400,
  );
  const order = orderAt(state.orders, member.orderId);
  const quote = found(state.quotes[member.quoteId], "入户确认报价");
  requireRule(order.acceptedQuote === quote.id && quote.accepted, "QUOTE_REQUIRED", "入户报价未确认");
  const visit = scheduleVisit(state.calendar, order, quote, input.id, input.shift, window, stamp);
  holdParts(state.warehouse, order.location.area, visit, quote, stamp);
  member.visitId = visit.id;
  return visit;
}

/** 通用 visit.schedule 动作的联合批次挂钩：保证联合户的预约落在停水窗口内并回写关联。 */
export function attachJointVisit(book: JointBook, orderId: string, visit: Visit): void {
  const link = jointForOrder(book, orderId);
  if (!link || link.member.status !== "joined") {
    return;
  }
  const { group } = link;
  requireRule(
    visit.start >= group.property.start && visit.end <= group.property.end,
    "JOINT_WINDOW_CONTAIN",
    "联合户的入户时段必须落在物业停水窗口内",
    409,
  );
  requireRule(group.status !== "collecting", "JOINT_SLOT_NOT_CONFIRMED", "共用时段尚未对外确认");
  link.member.visitId = visit.id;
}

/** 通用 visit.move 动作的联合批次挂钩。 */
export function assertJointMoveWindow(book: JointBook, visit: Visit, window: Window): void {
  const link = jointForOrder(book, visit.orderId);
  if (!link || link.member.status !== "joined" || link.member.visitId !== visit.id) {
    return;
  }
  requireRule(
    window.start >= link.group.property.start && window.end <= link.group.property.end,
    "JOINT_WINDOW_CONTAIN",
    "改约后的入户时段必须仍在物业停水窗口内",
    409,
  );
}

/** 通用 visit.cancel 动作后同步联合户的入户时间关联。 */
export function detachJointVisit(book: JointBook, visit: Visit): void {
  const link = jointForOrder(book, visit.orderId);
  if (link && link.member.status === "joined" && link.member.visitId === visit.id) {
    delete link.member.visitId;
  }
}

/** 通用 order.cancel 动作后同步联合参与状态。 */
export function handleOrderCancelled(state: State, order: Order, reason: string, stamp: Stamp): void {
  const link = jointForOrder(state.joints, order.id);
  if (!link || link.member.status !== "joined") {
    return;
  }
  const { group, member } = link;
  const afterStart = group.status === "shutoff" || group.status === "signed";
  member.status = afterStart ? "withdrawn-after-start" : "withdrawn-before-start";
  member.withdrawn = {
    stamp,
    reason: text(reason, "取消原因"),
    phase: afterStart ? "after-start" : "before-start",
  };
  if (!afterStart && group.status === "confirmed") {
    group.assessments.push(assessFeasibility(state, group, stamp.at));
  }
}

export function startShutoff(state: State, input: JointGroupKey, stamp: Stamp): JointGroup {
  role(stamp.by, "desk", "technician");
  const group = found(state.joints[identifier(input.group, "联合批次号")], "联合批次");
  requireRule(group.status === "confirmed", "JOINT_STAGE", "只有已对外确认的批次可以登记停水开始");
  requireRule(
    stamp.at >= group.property.start && stamp.at < group.property.end,
    "JOINT_WINDOW_TIME",
    "登记实际停水时间必须落在物业给定的停水窗口内",
  );
  const active = activeMembers(group);
  requireRule(active.length > 0, "JOINT_NO_PARTICIPANTS", "没有合格参与户");
  const blockers: string[] = [];
  const roster: string[] = [];
  for (const member of active) {
    const order = state.orders[member.orderId];
    const quote = state.quotes[member.quoteId];
    const visit = member.visitId ? state.calendar.visits[member.visitId] : undefined;
    const hold = member.visitId ? state.warehouse.holds[member.visitId] : undefined;
    const problems: string[] = [];
    if (!order || order.outcome !== "open") {
      problems.push("工单不可用");
    }
    if (!quote?.accepted || order?.acceptedQuote !== quote.id) {
      problems.push("入户报价未确认");
    }
    if (!visit || visit.orderId !== member.orderId || visit.status === "cancelled") {
      problems.push("入户预约未安排或已取消");
    } else if (visit.start < group.property.start || visit.end > group.property.end) {
      problems.push("入户时段超出停水窗口");
    }
    if (!hold || hold.state !== "held" || hold.quoteId !== member.quoteId) {
      problems.push("用料预留缺失");
    }
    if (problems.length > 0) {
      blockers.push(member.orderId + "：" + problems.join("、"));
    } else {
      roster.push(member.orderId);
      member.rosterAt = stamp.at;
    }
  }
  requireRule(!blockers.length, "JOINT_NOT_READY", "尚有参与户不具备开工条件：" + blockers.join("；"));
  group.started = { stamp, roster };
  group.status = "shutoff";
  return group;
}

export function recordCommonSegment(
  state: State,
  input: JointCommonRecordInput,
  stamp: Stamp,
): JointCommonSegment {
  role(stamp.by, "desk", "technician");
  const group = found(state.joints[identifier(input.group, "联合批次号")], "联合批次");
  requireRule(!group.common, "COMMON_EXISTS", "公共段只交付一次，记录已存在");
  requireRule(group.status === "shutoff", "JOINT_STAGE", "停水开始后才能登记公共段施工记录");
  const id = identifier(input.id, "公共段记录号");
  const scope = text(input.scope, "公共段施工范围", 800);
  const costCents = integer(input.costCents, "公共成本", 1, 10_000_000_000);
  const note = text(input.note, "公共段说明", 800);
  requireRule(input.evidence.length <= 30, "EVIDENCE_LIMIT", "公共段凭证数量过多", 400);
  const evidence: JointCommonEvidence[] = [];
  const evidenceIds = new Set<string>();
  for (const item of input.evidence) {
    const evidenceId = identifier(item.id, "公共凭证号");
    requireRule(!evidenceIds.has(evidenceId), "DUPLICATE", "公共凭证编号重复", 400);
    evidenceIds.add(evidenceId);
    requireRule((COMMON_KINDS as readonly string[]).includes(item.kind), "EVIDENCE_KIND", "不支持的公共凭证类型", 400);
    requireRule(validDigest(item.sha256), "EVIDENCE_DIGEST", "凭证摘要应为 SHA-256 十六进制", 400);
    evidence.push({
      id: evidenceId,
      kind: item.kind,
      sha256: item.sha256,
      note: text(item.note, "凭证说明", 500),
      recorded: stamp,
      by: stamp.by,
    });
  }
  const recordDigest = fingerprint({
    id,
    groupId: group.id,
    scope,
    costCents,
    note,
    evidence: evidence.map(item => ({ id: item.id, kind: item.kind, sha256: item.sha256, note: item.note })),
  });
  const segment: JointCommonSegment = {
    id,
    groupId: group.id,
    scope,
    costCents,
    note,
    evidence,
    recorded: stamp,
    recordDigest,
  };
  group.common = segment;
  return segment;
}

/** 最大余数法把 cost 按权重分成整数分，保证各行合计与真实公共成本逐分一致。 */
export function splitCost(costCents: number, weights: number[]): number[] {
  const cost = BigInt(costCents);
  const bigWeights = weights.map(w => BigInt(Math.max(1, Math.trunc(w))));
  const weightTotal = bigWeights.reduce((sum, w) => sum + w, 0n);
  requireRule(weightTotal > 0n, "ALLOC_WEIGHT", "分摊权重无效", 400);
  const floors = bigWeights.map(w => (cost * w) / weightTotal);
  let assigned = floors.reduce((sum, value) => sum + value, 0n);
  let leftover = cost - assigned;
  const fractions = bigWeights.map((w, index) => ({ index, remainder: (cost * w) % weightTotal }));
  fractions.sort((a, b) => (b.remainder > a.remainder ? 1 : b.remainder < a.remainder ? -1 : a.index - b.index));
  for (const entry of fractions) {
    if (leftover <= 0n) {
      break;
    }
    floors[entry.index] = (floors[entry.index] ?? 0n) + 1n;
    leftover -= 1n;
  }
  const result = floors.map(value => Number(value));
  requireRule(total(result, "分摊金额") === costCents, "ALLOC_SUM", "分摊合计与公共成本不一致", 500);
  return result;
}

function ensureCommonShareInvoice(
  invoices: State["invoices"],
  group: JointGroup,
  row: AllocationRow,
  member: JointMember,
  stamp: Stamp,
): Invoice {
  const invoiceId = commonInvoiceId(group.id, row.orderId);
  const existing = invoices[invoiceId];
  if (existing) {
    member.chargeInvoice = invoiceId;
    member.chargeState = "posted";
    return existing;
  }
  const segment = found(group.common, "公共段记录");
  const line: InvoiceLine = {
    id: "common-share",
    label: "公共段分摊·" + group.building,
    scope: segment.scope,
    centsPerUnit: row.cents,
    units: 1,
    cents: row.cents,
    warrantyDays: 0,
  };
  const invoice: Invoice = {
    id: invoiceId,
    orderId: row.orderId,
    quoteId: member.quoteId,
    completionDigest: group.allocation?.digest ?? "",
    lines: [line],
    billed: stamp,
    originalCents: row.cents,
    payments: [],
    credits: [],
    refunds: [],
    joint: { group: group.id, kind: "common-share", allocationDigest: group.allocation?.digest ?? "" },
  };
  invoices[invoiceId] = invoice;
  member.chargeInvoice = invoiceId;
  member.chargeState = "posted";
  return invoice;
}

export function signCommonSegment(state: State, input: JointSignInput, stamp: Stamp): JointGroup {
  role(stamp.by, "desk");
  const group = found(state.joints[identifier(input.group, "联合批次号")], "联合批次");
  const segment = found(group.common, "公共段记录");
  requireRule(!segment.signed, "COMMON_SIGNED", "公共段记录已经签收，不能重复签收");
  const digest = text(input.digest, "签收摘要", 128);
  requireRule(digest === segment.recordDigest, "COMMON_DIGEST", "签收摘要与公共段记录不一致");
  requireRule(group.started, "JOINT_NOT_STARTED", "停水尚未开始，参与户名册未冻结");
  segment.signed = stamp;
  segment.signedBy = stamp.by;

  const roster = group.started.roster;
  const weights = roster.map(orderId => {
    const member = found(group.members[orderId], "名册参与户");
    return group.allocationMethod === "proportional" ? member.quoteTotalCents : 1;
  });
  const shares = splitCost(segment.costCents, weights);
  const rows: AllocationRow[] = roster.map((orderId, index) => {
    const member = found(group.members[orderId], "名册参与户");
    const cents = found(shares[index], "分摊金额");
    member.shareCents = cents;
    return { orderId, customer: member.customer, cents };
  });
  const allocation: JointAllocation = {
    method: group.allocationMethod,
    costCents: segment.costCents,
    frozenAt: group.started.stamp.at,
    computedAt: stamp.at,
    rows,
    totalCents: total(rows.map(row => row.cents)),
    digest: fingerprint({
      method: group.allocationMethod,
      costCents: segment.costCents,
      frozenAt: group.started.stamp.at,
      rows: rows.map(row => ({ orderId: row.orderId, cents: row.cents })),
    }),
  };
  requireRule(allocation.totalCents === segment.costCents, "ALLOC_SUM", "分摊合计与真实公共成本不一致", 500);
  group.allocation = allocation;
  for (const row of rows) {
    const member = found(group.members[row.orderId], "名册参与户");
    ensureCommonShareInvoice(state.invoices, group, row, member, stamp);
  }
  group.status = "signed";
  return group;
}

export function billJointShares(
  state: State,
  input: JointBillInput,
  stamp: Stamp,
): { group: string; invoices: string[] } {
  role(stamp.by, "desk", "finance");
  const group = found(state.joints[identifier(input.group, "联合批次号")], "联合批次");
  const allocation = found(group.allocation, "公共费用分摊");
  const orderFilter = input.order === undefined ? undefined : identifier(input.order, "工单号");
  const rows = orderFilter === undefined
    ? allocation.rows
    : allocation.rows.filter(row => row.orderId === orderFilter);
  requireRule(rows.length > 0, "JOINT_MEMBER", "该户不在停水开始时的合格名册中");
  const invoiceIds: string[] = [];
  for (const row of rows) {
    const member = found(group.members[row.orderId], "名册参与户");
    invoiceIds.push(ensureCommonShareInvoice(state.invoices, group, row, member, stamp).id);
  }
  return { group: group.id, invoices: invoiceIds };
}

export interface WithdrawResult {
  group: JointGroup;
  phase: "before-start" | "after-start";
  assessment?: Feasibility;
}

export function withdrawJointMember(state: State, input: JointWithdrawInput, stamp: Stamp): WithdrawResult {
  role(stamp.by, "desk", "customer");
  const group = found(state.joints[identifier(input.group, "联合批次号")], "联合批次");
  requireRule(group.status !== "cancelled", "JOINT_CANCELLED", "联合批次已取消");
  const orderId = identifier(input.order, "工单号");
  const member = found(group.members[orderId], "联合参与户");
  requireRule(member.status === "joined", "JOINT_WITHDRAWN", "该户已退出联合批次");
  const reason = text(input.reason, "撤回原因", 800);
  if (stamp.by.role === "customer") {
    authorizeCustomer(orderAt(state.orders, orderId), stamp.by);
  }
  const afterStart = group.status === "shutoff" || group.status === "signed";
  const phase = afterStart ? "after-start" : "before-start";
  const order = orderAt(state.orders, orderId);

  if (!afterStart) {
    if (member.visitId) {
      const visit = state.calendar.visits[member.visitId];
      if (visit && visit.status !== "scheduled" && visit.status !== "cancelled") {
        throw new RuleError("JOINT_VISIT_STAGE", "该户入户工作已开始，不能按停水前撤回处理");
      }
      cancelMemberVisit(state, member, order, reason, stamp);
    }
    member.status = "withdrawn-before-start";
    member.withdrawn = { stamp, reason, phase };
    const assessment = assessFeasibility(state, group, stamp.at);
    group.assessments.push(assessment);
    return { group, phase, assessment };
  }

  // 停水已经开始：冻结名册与公共承诺不变；退出只影响尚未发生的入户项目。
  if (member.visitId) {
    const visit = state.calendar.visits[member.visitId];
    if (visit && visit.status === "scheduled") {
      cancelMemberVisit(state, member, order, reason, stamp);
    }
  }
  member.status = "withdrawn-after-start";
  member.withdrawn = { stamp, reason, phase };
  return { group, phase };
}

export function cancelJoint(state: State, input: JointCancelInput, stamp: Stamp): JointGroup {
  role(stamp.by, "desk");
  const group = found(state.joints[identifier(input.group, "联合批次号")], "联合批次");
  requireRule(
    group.status === "collecting" || group.status === "confirmed",
    "JOINT_STAGE",
    "停水开始后不能取消整个联合批次，请按户办理退出",
  );
  const reason = text(input.reason, "取消原因", 800);
  cancelAllActiveVisits(state, group, reason, stamp);
  group.status = "cancelled";
  group.cancelled = { stamp, by: stamp.by, reason };
  return group;
}

export function assessJoint(state: State, input: JointGroupKey, stamp: Stamp): Feasibility {
  role(stamp.by, "desk");
  const group = found(state.joints[identifier(input.group, "联合批次号")], "联合批次");
  const assessment = assessFeasibility(state, group, stamp.at);
  group.assessments.push(assessment);
  return assessment;
}

/** 客户视角：只返回本户相关信息与允许查阅的公共段证据，不含其他住户工单细节。 */
export function customerJointView(group: JointGroup, customerId: string): Record<string, unknown> {
  const member = Object.values(group.members).find(item => item.customer === customerId);
  requireRule(member !== undefined, "OWNER", "您不是该联合批次的参与户", 403);
  return {
    id: group.id,
    building: group.building,
    area: group.area,
    category: group.category,
    property: group.property,
    minHouseholds: group.minHouseholds,
    allocationMethod: group.allocationMethod,
    status: group.status,
    created: group.created,
    confirmedSlot: group.confirmedSlot,
    started: group.started,
    assessments: group.assessments,
    cancelled: group.cancelled,
    latestAssessment: group.assessments.at(-1),
    common: group.common
      ? {
          id: group.common.id,
          scope: group.common.scope,
          costCents: group.common.costCents,
          note: group.common.note,
          recorded: group.common.recorded,
          signed: group.common.signed,
          recordDigest: group.common.recordDigest,
          evidence: group.common.evidence,
        }
      : undefined,
    allocation: group.allocation
      ? {
          method: group.allocation.method,
          costCents: group.allocation.costCents,
          totalCents: group.allocation.totalCents,
          frozenAt: group.allocation.frozenAt,
          computedAt: group.allocation.computedAt,
          digest: group.allocation.digest,
          rows: group.allocation.rows.map(row => ({ orderId: row.orderId, cents: row.cents })),
        }
      : undefined,
    me: {
      orderId: member.orderId,
      status: member.status,
      joined: member.joined,
      withdrawn: member.withdrawn,
      visitId: member.visitId,
      shareCents: member.shareCents,
      chargeState: member.chargeState,
      chargeInvoice: member.chargeInvoice,
    },
  };
}

export function staffJointSummary(group: JointGroup): Record<string, unknown> {
  const members = Object.values(group.members);
  return {
    id: group.id,
    building: group.building,
    area: group.area,
    category: group.category,
    status: group.status,
    property: group.property,
    minHouseholds: group.minHouseholds,
    allocationMethod: group.allocationMethod,
    memberCount: members.length,
    activeCount: activeMembers(group).length,
    withdrawnCount: members.filter(member => member.status.startsWith("withdrawn")).length,
    hasCommon: Boolean(group.common),
    commonCostCents: group.common?.costCents ?? null,
    allocatedTotalCents: group.allocation?.totalCents ?? null,
    created: group.created,
    latestAssessment: group.assessments.at(-1),
  };
}

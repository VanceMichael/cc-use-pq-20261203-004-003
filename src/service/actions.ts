import { found, identifier, requireRule, text } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import type { State } from "../persistence/state.js";
import type { Mutation } from "../persistence/database.js";
import { cancelOrder, completeOrder, openOrder, orderAt } from "../intake/orders.js";
import type { RequestInput } from "../intake/orders.js";
import { publishPrices } from "../offer/catalog.js";
import type { PriceInput } from "../offer/catalog.js";
import { acceptedQuote, confirmQuote, declineQuote, issueQuote } from "../offer/quotes.js";
import type { Selection } from "../offer/quotes.js";
import { beginVisit, cancelVisit, finishVisit, moveVisit, registerShift, scheduleVisit } from "../dispatch/calendar.js";
import type { Shift, Window } from "../dispatch/calendar.js";
import { consumeParts, holdParts, postMovement, releaseParts } from "../dispatch/materials.js";
import { recordEvidence } from "../field/evidence.js";
import type { EvidenceInput } from "../field/evidence.js";
import { acceptCompletion, confirmable, disputeCompletion, logWork, sendCompletion } from "../field/work.js";
import type { WorkInput } from "../field/work.js";
import { issueInvoice, settlePayment, settleRefund } from "../settlement/invoice.js";
import type { Payment } from "../settlement/invoice.js";
import { addClaimNote, assessClaim, openClaim, resolveClaim, withheldTotal } from "../aftercare/claims.js";
import type { ClaimInput } from "../aftercare/claims.js";
import {
  assessJoint,
  attachJointVisit,
  assertJointMoveWindow,
  billJointShares,
  cancelJoint,
  confirmJointSlot,
  createJoint,
  detachJointVisit,
  handleOrderCancelled,
  joinJoint,
  recordCommonSegment,
  scheduleJointVisit,
  signCommonSegment,
  startShutoff,
  withdrawJointMember,
} from "../joint/group.js";
import type {
  JointBillInput,
  JointCancelInput,
  JointCommonRecordInput,
  JointCreateInput,
  JointJoinInput,
  JointScheduleInput,
  JointSignInput,
  JointWithdrawInput,
} from "../joint/group.js";
import {
  normalizeJointBill,
  normalizeJointCancel,
  normalizeJointCommonRecord,
  normalizeJointCreate,
  normalizeJointGroupKey,
  normalizeJointJoin,
  normalizeJointSchedule,
  normalizeJointSign,
  normalizeJointWithdraw,
  normalizeSmartConfirm,
} from "../joint/aliases.js";

interface OrderKey { order: string }
interface VisitKey { visit: string }
interface ClaimKey { claim: string }
interface InvoiceKey { invoice: string }
interface Why { reason: string }
interface Digest { digest: string }

export interface ActionInputs {
  "price.publish": { id: string; effectiveAt: number; entries: PriceInput[] };
  "order.open": RequestInput;
  "order.cancel": OrderKey & Why;
  "quote.issue": OrderKey & { id: string; validUntil: number; selections: Selection[] };
  "quote.confirm": OrderKey & Digest & { quote: string };
  "quote.decline": OrderKey & Why & { quote: string };
  "shift.register": Shift;
  "stock.adjust": { area: string; code: string; amount: number; reason: string };
  "visit.schedule": OrderKey & Window & { id: string; shift: string };
  "visit.move": VisitKey & Window & { shift: string };
  "visit.cancel": VisitKey & Why;
  "visit.begin": VisitKey;
  "evidence.record": VisitKey & EvidenceInput;
  "work.log": VisitKey & WorkInput;
  "work.send": VisitKey;
  "work.object": VisitKey & Digest & Why;
  "work.confirm": VisitKey & Digest;
  "payment.record": InvoiceKey & { id: string; cents: number; channel: Payment["channel"] };
  "refund.record": InvoiceKey & { id: string; cents: number };
  "claim.open": OrderKey & ClaimInput;
  "claim.note": ClaimKey & { note: string; sha256?: string };
  "claim.assess": ClaimKey & { remedy: "none" | "refund" | "revisit"; cents: number; note: string };
  "claim.resolve": ClaimKey & { note: string };
  "joint.create": JointCreateInput;
  "joint.join": JointJoinInput;
  "joint.confirm-slot": { group: string };
  "joint.schedule": JointScheduleInput;
  "joint.start": { group: string };
  "joint.common.record": JointCommonRecordInput;
  "joint.common.sign": JointSignInput;
  "joint.withdraw": JointWithdrawInput;
  "joint.cancel": JointCancelInput;
  "joint.assess": { group: string };
  "joint.bill": JointBillInput;
}

type Handlers = {
  [K in keyof ActionInputs]: (s: State, x: ActionInputs[K], at: Stamp) => Mutation<unknown>;
};

function visitContext(state: State, visitId: string) {
  const visit = found(state.calendar.visits[identifier(visitId, "预约号")], "预约");
  const order = orderAt(state.orders, visit.orderId);
  const quote = found(state.quotes[visit.quoteId], "确认报价");
  return { order, visit, quote };
}

function claimContext(state: State, id: string) {
  const claim = found(state.claims[identifier(id, "售后单号")], "售后");
  const order = orderAt(state.orders, claim.orderId);
  const invoice = found(state.invoices[claim.invoiceId], "账单");
  return { claim, order, invoice };
}

function result<T>(subject: string, value: T) {
  return { subject, value };
}

export const handlers: Handlers = {
  "price.publish"(s, x, stamp) {
    return result(x.id, publishPrices(s.catalog, x.id, x.effectiveAt, x.entries, stamp));
  },
  "order.open"(s, x, stamp) {
    return result(x.id, openOrder(s.orders, x, stamp));
  },
  "order.cancel"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    cancelOrder(order, x.reason, stamp);
    handleOrderCancelled(s, order, x.reason, stamp);
    return result(order.id, order);
  },
  "quote.issue"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, issueQuote(s.quotes, s.catalog, order, x.id, x.validUntil, x.selections, stamp));
  },
  "quote.confirm"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, confirmQuote(found(s.quotes[identifier(x.quote)], "报价"), order, x.digest, stamp));
  },
  "quote.decline"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    return result(order.id, declineQuote(found(s.quotes[identifier(x.quote)], "报价"), order, x.reason, stamp));
  },
  "shift.register"(s, x, stamp) {
    return result(x.id, registerShift(s.calendar, x, stamp));
  },
  "stock.adjust"(s, x, stamp) {
    return result(x.area, postMovement(s.warehouse, x.area, x.code, x.amount, x.reason, stamp));
  },
  "visit.schedule"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    const quote = acceptedQuote(s.quotes, order);
    const visit = scheduleVisit(s.calendar, order, quote, x.id, x.shift, x, stamp);
    holdParts(s.warehouse, order.location.area, visit, quote, stamp);
    attachJointVisit(s.joints, order.id, visit);
    return result(order.id, visit);
  },
  "visit.move"(s, x, stamp) {
    const { order, quote, visit } = visitContext(s, x.visit);
    const moved = moveVisit(s.calendar, order, quote, visit, x.shift, x, stamp);
    assertJointMoveWindow(s.joints, moved, x);
    return result(order.id, moved);
  },
  "visit.cancel"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    cancelVisit(order, visit, text(x.reason, "取消原因"), stamp);
    releaseParts(s.warehouse, visit, stamp);
    detachJointVisit(s.joints, visit);
    return result(order.id, visit);
  },
  "visit.begin"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    return result(order.id, beginVisit(visit, stamp));
  },
  "evidence.record"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, recordEvidence(s.evidence, visit, quote, x, stamp));
  },
  "work.log"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, logWork(s.field, s.evidence, visit, quote, x, stamp));
  },
  "work.send"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    return result(order.id, sendCompletion(s.field, visit, quote, stamp));
  },
  "work.object"(s, x, stamp) {
    const { order, visit } = visitContext(s, x.visit);
    return result(order.id, disputeCompletion(s.field, order, visit, x.digest, x.reason, stamp));
  },
  "work.confirm"(s, x, stamp) {
    const { order, visit, quote } = visitContext(s, x.visit);
    const completion = confirmable(s.field, order, visit, x.digest, stamp);
    acceptCompletion(completion, stamp);
    const invoice = issueInvoice(s.invoices, order, quote, completion, stamp);
    const used = new Map<string, number>();
    for (const line of quote.lines.filter(item => item.price.kind === "part")) {
      const actual = found(completion.lines.find(item => item.lineId === line.id), "材料施工记录");
      used.set(line.price.code, actual.quantity);
    }
    finishVisit(visit, stamp);
    consumeParts(s.warehouse, visit, used, stamp);
    completeOrder(order, invoice.id, stamp);
    return result(order.id, invoice);
  },
  "payment.record"(s, x, stamp) {
    const invoice = found(s.invoices[identifier(x.invoice)], "账单");
    const withheld = withheldTotal(s.claims, invoice);
    return result(invoice.orderId, settlePayment(s.invoices, invoice, x.id, x.cents, x.channel, withheld, stamp));
  },
  "refund.record"(s, x, stamp) {
    const invoice = found(s.invoices[identifier(x.invoice)], "账单");
    return result(invoice.orderId, settleRefund(s.invoices, invoice, x.id, x.cents, stamp));
  },
  "claim.open"(s, x, stamp) {
    const order = orderAt(s.orders, x.order);
    requireRule(order.invoice, "CLAIM_ORDER", "工单尚未出账");
    const invoice = found(s.invoices[order.invoice], "账单");
    return result(order.id, openClaim(s.claims, order, invoice, x, stamp));
  },
  "claim.note"(s, x, stamp) {
    const { order, claim } = claimContext(s, x.claim);
    return result(order.id, addClaimNote(claim, order, x.note, x.sha256, stamp));
  },
  "claim.assess"(s, x, stamp) {
    const { order, invoice, claim } = claimContext(s, x.claim);
    return result(order.id, assessClaim(claim, invoice, x.remedy, x.cents, x.note, stamp));
  },
  "claim.resolve"(s, x, stamp) {
    const { order, invoice, claim } = claimContext(s, x.claim);
    return result(order.id, resolveClaim(claim, invoice, x.note, stamp));
  },
  "joint.create"(s, x, stamp) {
    return result(x.id, createJoint(s.joints, x, stamp));
  },
  "joint.join"(s, x, stamp) {
    const member = joinJoint(s.joints, s.orders, s.quotes, x, stamp);
    return result(x.group, { group: x.group, order: member.orderId, status: member.status });
  },
  "joint.confirm-slot"(s, x, stamp) {
    return result(x.group, confirmJointSlot(s, x, stamp));
  },
  "joint.schedule"(s, x, stamp) {
    const visit = scheduleJointVisit(s, x, stamp);
    return result(x.group, visit);
  },
  "joint.start"(s, x, stamp) {
    return result(x.group, startShutoff(s, x, stamp));
  },
  "joint.common.record"(s, x, stamp) {
    return result(x.group, recordCommonSegment(s, x, stamp));
  },
  "joint.common.sign"(s, x, stamp) {
    return result(x.group, signCommonSegment(s, x, stamp));
  },
  "joint.withdraw"(s, x, stamp) {
    return result(x.group, withdrawJointMember(s, x, stamp));
  },
  "joint.cancel"(s, x, stamp) {
    return result(x.group, cancelJoint(s, x, stamp));
  },
  "joint.assess"(s, x, stamp) {
    return result(x.group, assessJoint(s, x, stamp));
  },
  "joint.bill"(s, x, stamp) {
    return result(x.group, billJointShares(s, x, stamp));
  },
};

type AnyActionHandler = (s: State, x: never, at: Stamp) => Mutation<unknown>;

interface AliasSpec {
  to: keyof Handlers;
  normalize: (raw: unknown) => Record<string, unknown>;
}

const aliasSpecs: Record<string, AliasSpec> = {
  "group.create": { to: "joint.create", normalize: normalizeJointCreate },
  "group.open": { to: "joint.create", normalize: normalizeJointCreate },
  "group.register": { to: "joint.create", normalize: normalizeJointCreate },
  "group.join": { to: "joint.join", normalize: normalizeJointJoin },
  "group.enroll": { to: "joint.join", normalize: normalizeJointJoin },
  "group.confirm-slot": { to: "joint.confirm-slot", normalize: normalizeJointGroupKey },
  "group.slot-confirm": { to: "joint.confirm-slot", normalize: normalizeJointGroupKey },
  "group.schedule": { to: "joint.schedule", normalize: normalizeJointSchedule },
  "group.start": { to: "joint.start", normalize: normalizeJointGroupKey },
  "group.begin": { to: "joint.start", normalize: normalizeJointGroupKey },
  "group.common.record": { to: "joint.common.record", normalize: normalizeJointCommonRecord },
  "group.common.upload": { to: "joint.common.record", normalize: normalizeJointCommonRecord },
  "group.common.sign": { to: "joint.common.sign", normalize: normalizeJointSign },
  "group.sign-common": { to: "joint.common.sign", normalize: normalizeJointSign },
  "group.withdraw": { to: "joint.withdraw", normalize: normalizeJointWithdraw },
  "group.cancel": { to: "joint.cancel", normalize: normalizeJointCancel },
  "group.assess": { to: "joint.assess", normalize: normalizeJointGroupKey },
  "group.reassess": { to: "joint.assess", normalize: normalizeJointGroupKey },
  "group.bill": { to: "joint.bill", normalize: normalizeJointBill },
  "group.allocate": { to: "joint.bill", normalize: normalizeJointBill },
  "joint.open": { to: "joint.create", normalize: normalizeJointCreate },
  "joint.enroll": { to: "joint.join", normalize: normalizeJointJoin },
  "joint.slot-confirm": { to: "joint.confirm-slot", normalize: normalizeJointGroupKey },
  "joint.begin": { to: "joint.start", normalize: normalizeJointGroupKey },
  "joint.sign-common": { to: "joint.common.sign", normalize: normalizeJointSign },
  "joint.allocate": { to: "joint.bill", normalize: normalizeJointBill },
};

for (const [kind, spec] of Object.entries(aliasSpecs)) {
  (handlers as Record<string, unknown>)[kind] = (s: State, raw: unknown, at: Stamp): Mutation<unknown> =>
    (handlers[spec.to] as unknown as AnyActionHandler)(s, spec.normalize(raw) as never, at);
}

// `confirm` 在不同调用方语义不同：带 order 的是住户确认条款，否则是网点确认共用时段。
for (const kind of ["group.confirm", "joint.confirm"]) {
  (handlers as Record<string, unknown>)[kind] = (s: State, raw: unknown, at: Stamp): Mutation<unknown> => {
    const smart = normalizeSmartConfirm(raw);
    return (handlers[smart.target] as unknown as AnyActionHandler)(s, smart.input as never, at);
  };
}

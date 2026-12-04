import test from "node:test";
import { strict as assert } from "node:assert";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { repairServer } from "../src/http/server.js";
import { scenario, desk, outsider, tech, finance, reviewer, digest, start, slot, hour, day } from "./scenario.js";
import type { Actor } from "../src/domain/shared.js";
import { stockBalance } from "../src/dispatch/materials.js";
import { cashStatement } from "../src/service/queries.js";
import { finalDossier } from "../src/operations/dossier.js";
import { reconcile } from "../src/operations/reconcile.js";
import { jointDetail, jointList } from "../src/joint/query.js";
import { splitCost } from "../src/joint/group.js";
import type { JointGroup, WithdrawResult } from "../src/joint/group.js";
import type { Quote } from "../src/offer/quotes.js";
import type { Completion } from "../src/field/work.js";
import type { Invoice } from "../src/settlement/invoice.js";

const MIN = 60_000;

interface House {
  actor: Actor;
  order: string;
  quote: Quote;
  visit: string;
  from: number;
  to: number;
}

interface JointHarness {
  s: ReturnType<typeof scenario>;
  houses: House[];
  groupId: string;
  termsDigest: string;
}

function setupJoint(options: { count?: number; min?: number; method?: "equal" | "proportional"; stock?: number } = {}): JointHarness {
  const count = options.count ?? 3;
  const min = options.min ?? 2;
  const s = scenario();
  s.seed(); // p1：fit 人工 7700/35 分钟、part 阀门 3500、trip 上门费；班次 s1=worker，[slot, slot+3h]
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: options.stock ?? count + 2, reason: "联合批次统一备料" });
  const houses: House[] = [];
  for (let i = 1; i <= count; i += 1) {
    const actor: Actor = { id: "jh" + i, role: "customer" };
    const order = "jo" + i;
    s.act("order.open", actor, {
      id: order,
      customer: actor.id,
      asset: "inlet-main",
      category: "pipe",
      issue: "同一栋楼进水管需要维修",
      location: { area: "north", site: "海棠园3号楼", accessNote: "物业统一关总阀时段上门" },
    });
    const quote = s.act("quote.issue", desk, {
      order,
      id: "jq" + i,
      validUntil: start + day,
      selections: [
        { code: "fit", quantity: 1, scope: "户内进水主管" },
        { code: "part", quantity: 1, scope: "户内进水阀" },
      ],
    }).value as Quote;
    s.act("quote.confirm", actor, { order, quote: quote.id, digest: quote.digest });
    houses.push({
      actor,
      order,
      quote,
      visit: "jv" + i,
      from: slot + (i - 1) * 40 * MIN,
      to: slot + i * 40 * MIN,
    });
  }
  const groupId = "jg";
  s.act("joint.create", desk, {
    id: groupId,
    building: "海棠园3号楼",
    area: "north",
    category: "pipe",
    start: slot,
    end: slot + 3 * hour,
    minHouseholds: min,
    allocationMethod: options.method ?? "equal",
  });
  const termsDigest = s.db.read().value.joints[groupId]!.termsDigest;
  return { s, houses, groupId, termsDigest };
}

function joinAll(h: JointHarness): void {
  for (const house of h.houses) {
    h.s.act("joint.join", house.actor, { group: h.groupId, order: house.order, digest: h.termsDigest });
  }
}

function scheduleAll(h: JointHarness): void {
  for (const house of h.houses) {
    h.s.act("joint.schedule", desk, {
      group: h.groupId, order: house.order, id: house.visit, shift: "s1",
      start: house.from, end: house.to,
    });
  }
}

function completeHouse(h: JointHarness, house: House, at: number): Invoice {
  const s = h.s;
  s.setTime(at);
  s.act("visit.begin", tech, { visit: house.visit });
  const fitIds: string[] = [];
  for (const kind of ["before", "after"] as const) {
    const id = house.order + "-fit-" + kind;
    s.act("evidence.record", tech, {
      visit: house.visit, lineId: "fit", kind, id, sha256: digest, note: "户内人工施工凭证",
    });
    fitIds.push(id);
  }
  s.act("work.log", tech, {
    visit: house.visit, lineId: "fit", quantity: 1, evidenceIds: fitIds, outcome: "更换户内进水管人工",
  });
  const partIds: string[] = [];
  for (const kind of ["before", "after", "serial"] as const) {
    const id = house.order + "-part-" + kind;
    s.act("evidence.record", tech, {
      visit: house.visit, lineId: "part", kind, id, sha256: digest, note: "进水阀凭证",
    });
    partIds.push(id);
  }
  s.act("work.log", tech, {
    visit: house.visit, lineId: "part", quantity: 1, evidenceIds: partIds, outcome: "更换合格进水阀",
  });
  const done = s.act("work.send", tech, { visit: house.visit }).value as Completion;
  return s.act("work.confirm", house.actor, { visit: house.visit, digest: done.digest }).value as Invoice;
}

function recordAndSignCommon(h: JointHarness, costCents: number, at: number): JointGroup {
  const s = h.s;
  s.setTime(at);
  s.act("joint.common.record", tech, {
    group: h.groupId,
    id: "common-1",
    scope: "楼栋公共进水段与总阀更换（统一停水一次）",
    costCents,
    note: "物业见证，公共段一次施工完成",
    evidence: [
      { id: "common-before", kind: "before", sha256: digest, note: "关阀前公共段" },
      { id: "common-after", kind: "after", sha256: digest, note: "修复后公共段" },
    ],
  });
  const record = s.db.read().value.joints[h.groupId]!.common!;
  s.setTime(at + MIN);
  return s.act("joint.common.sign", desk, { group: h.groupId, digest: record.recordDigest }).value as JointGroup;
}

function pay(s: ReturnType<typeof scenario>, invoiceId: string, cents: number, receipt: string, actor = finance): void {
  s.act("payment.record", actor, { invoice: invoiceId, cents, channel: "bank", id: receipt });
}

test("分摊算法：整数分严格合计且最大余数分配可复算", () => {
  assert.deepEqual(splitCost(10000, [1, 1, 1]), [3334, 3333, 3333]);
  assert.deepEqual(splitCost(9999, [1, 1, 1]), [3333, 3333, 3333]);
  assert.deepEqual(splitCost(100, [1, 1]), [50, 50]);
  const weighted = splitCost(100000, [7700, 3500, 500]);
  assert.equal(weighted.reduce((a, b) => a + b, 0), 100000);
  assert.ok(weighted.every(value => value > 0));
  const two = splitCost(1, [1, 1, 1]);
  assert.deepEqual(two.sort((a, b) => b - a), [1, 0, 0]);
});

test("各户分别确认入户项目与共用计法，达到最少户数前不得对外确认时段", t => {
  const h = setupJoint({ count: 3, min: 2 });
  t.after(() => h.s.db.close());
  assert.throws(() => h.s.act("joint.confirm-slot", desk, { group: h.groupId }), { code: "JOINT_GATE" });
  assert.throws(() => h.s.act("joint.join", h.houses[0]!.actor, {
    group: h.groupId, order: h.houses[0]!.order, digest: "not-the-terms-digest",
  }), { code: "JOINT_DIGEST" });
  assert.throws(() => h.s.act("joint.join", outsider, {
    group: h.groupId, order: h.houses[0]!.order, digest: h.termsDigest,
  }), { code: "OWNER" });
  h.s.act("joint.join", h.houses[0]!.actor, { group: h.groupId, order: h.houses[0]!.order, digest: h.termsDigest });
  h.s.act("joint.join", h.houses[1]!.actor, { group: h.groupId, order: h.houses[1]!.order, digest: h.termsDigest });
  assert.throws(() => h.s.act("joint.join", h.houses[0]!.actor, {
    group: h.groupId, order: h.houses[0]!.order, digest: h.termsDigest,
  }), { code: "JOINT_MEMBER_EXISTS" });
  const confirmed = h.s.act("joint.confirm-slot", desk, { group: h.groupId }).value as JointGroup;
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.confirmedSlot?.confirmedCount, 2);
  assert.equal(confirmed.confirmedSlot?.minHouseholds, 2);
  assert.throws(() => h.s.act("joint.join", h.houses[2]!.actor, {
    group: h.groupId, order: h.houses[2]!.order, digest: h.termsDigest,
  }), { code: "JOINT_SLOT_LOCKED" });
  assert.throws(() => h.s.act("joint.schedule", desk, {
    group: h.groupId, order: h.houses[0]!.order, id: "outside", shift: "s1",
    start: slot - hour, end: slot - hour + 40 * MIN,
  }), { code: "JOINT_WINDOW_CONTAIN" });
  assert.deepEqual(reconcile(h.s.db.read().value), []);
});

test("停水前撤回释放用料和入户时间，剩余户满足门槛时仍按原窗口走完全流程", t => {
  const h = setupJoint({ count: 3, min: 2, stock: 3 });
  t.after(() => h.s.db.close());
  joinAll(h);
  h.s.act("joint.confirm-slot", desk, { group: h.groupId });
  scheduleAll(h);
  assert.equal(h.s.db.read().value.warehouse.holds.jv3?.state, "held");
  assert.equal(stockBalance(h.s.db.read().value.warehouse, "north", "part").available, 0);

  // 第三户在停水开始前由本人撤回
  const withdrawn = h.s.act("joint.withdraw", h.houses[2]!.actor, {
    group: h.groupId, order: "jo3", reason: "出差无法留人",
  }).value as WithdrawResult;
  assert.equal(withdrawn.phase, "before-start");
  assert.equal(withdrawn.assessment?.remaining, 2);
  assert.equal(withdrawn.assessment?.countOk, true);
  assert.equal(withdrawn.assessment?.canStartInWindow, true);
  assert.deepEqual(withdrawn.assessment?.blockers, []);
  const afterWithdraw = h.s.db.read().value;
  assert.equal(afterWithdraw.joints.jg!.members.jo3!.status, "withdrawn-before-start");
  assert.equal(afterWithdraw.calendar.visits.jv3!.status, "cancelled");
  assert.equal(afterWithdraw.warehouse.holds.jv3!.state, "released");
  assert.equal(afterWithdraw.orders.jo3!.liveVisit, undefined);
  assert.equal(stockBalance(afterWithdraw.warehouse, "north", "part").available, 1);

  // 剩余两户在原窗口登记停水开始，名册只含合格的两户
  h.s.setTime(slot);
  const started = h.s.act("joint.start", desk, { group: h.groupId }).value as JointGroup;
  assert.deepEqual(started.started?.roster, ["jo1", "jo2"]);

  const signed = recordAndSignCommon(h, 10000, slot + 5 * MIN);
  assert.equal(signed.status, "signed");
  assert.deepEqual(signed.allocation?.rows.map(r => r.orderId), ["jo1", "jo2"]);
  assert.deepEqual(signed.allocation?.rows.map(r => r.cents), [5000, 5000]);
  assert.equal(signed.allocation?.totalCents, 10000);

  // 两户各自完成自家施工与确认
  const inv1 = completeHouse(h, h.houses[0]!, slot + 7 * MIN);
  const inv2 = completeHouse(h, h.houses[1]!, slot + 47 * MIN);
  assert.equal(inv1.originalCents, 11200);
  assert.equal(inv2.originalCents, 11200);

  // 公共分摊账单独立存在且金额合计等于唯一公共成本
  const state = h.s.db.read().value;
  const common1 = state.invoices[state.joints.jg!.members.jo1!.chargeInvoice!]!;
  const common2 = state.invoices[state.joints.jg!.members.jo2!.chargeInvoice!]!;
  assert.equal(common1.originalCents, 5000);
  assert.equal(common2.originalCents, 5000);
  assert.equal(common1.joint?.kind, "common-share");

  pay(h.s, inv1.id, 11200, "pay-private-jo1");
  pay(h.s, inv2.id, 11200, "pay-private-jo2");
  pay(h.s, common1.id, 5000, "pay-common-jo1");
  pay(h.s, common2.id, 5000, "pay-common-jo2");

  const report = cashStatement(h.s.db, start - day, start + 10 * day, finance);
  assert.equal(report.totals.billed, 32400);
  assert.equal(report.totals.cash, 32400);

  // 住户只能看到自己的视图与公共证据；撤回户仍可看到批次但不再有分摊
  const view1 = jointDetail(h.s.db, "jg", h.houses[0]!.actor);
  assert.equal((view1.joint as { me: { shareCents: number } }).me.shareCents, 5000);
  const customerJoint = view1.joint as { common: { evidence: unknown[] }; allocation: { rows: unknown[] } };
  assert.equal(customerJoint.common?.evidence.length, 2);
  assert.equal(customerJoint.allocation?.rows.length, 2);
  const view3 = jointDetail(h.s.db, "jg", h.houses[2]!.actor);
  assert.equal((view3.joint as { me: { status: string; shareCents?: number } }).me.status, "withdrawn-before-start");
  assert.equal((view3.joint as { me: { shareCents?: number } }).me.shareCents, undefined);
  assert.throws(() => jointDetail(h.s.db, "jg", outsider), { code: "OWNER" });

  // 凭据包内包含允许查阅的公共段证据，但私有证据仍只来自本户预约
  const dossier1 = finalDossier(h.s.db, "jo1", h.houses[0]!.actor);
  assert.equal(dossier1.joint?.common?.evidence.length, 2);
  assert.equal(dossier1.completion.evidence.length, 5);
  assert.throws(() => finalDossier(h.s.db, "jo1", h.houses[1]!.actor), { code: "ROLE" });

  assert.deepEqual(reconcile(h.s.db.read().value), []);
});

test("低于最少户数的提前撤回被判定原窗口不可开工，整批取消后工单可单独重约", t => {
  const h = setupJoint({ count: 3, min: 3, stock: 3 });
  t.after(() => h.s.db.close());
  joinAll(h);
  h.s.act("joint.confirm-slot", desk, { group: h.groupId });
  scheduleAll(h);
  const withdrawn = h.s.act("joint.withdraw", desk, { group: h.groupId, order: "jo3", reason: "放弃维修" }).value as WithdrawResult;
  assert.equal(withdrawn.assessment?.remaining, 2);
  assert.equal(withdrawn.assessment?.canStartInWindow, false);
  assert.ok(withdrawn.assessment?.blockers.includes("MIN_HOUSEHOLDS"));

  h.s.act("joint.cancel", desk, { group: h.groupId, reason: "不足最少户数，改期再组织" });
  const state = h.s.db.read().value;
  assert.equal(state.joints.jg!.status, "cancelled");
  for (const id of ["jv1", "jv2", "jv3"]) {
    assert.equal(state.calendar.visits[id]!.status, "cancelled");
  }
  for (const order of ["jo1", "jo2", "jo3"]) {
    assert.equal(state.orders[order]!.liveVisit, undefined);
  }
  assert.equal(stockBalance(state.warehouse, "north", "part").available, 3);
  assert.deepEqual(reconcile(state), []);

  // 批次取消后，剩余工单回到普通流程，可以在原班次内单独预约新时段
  h.s.act("visit.schedule", desk, {
    order: "jo1", id: "jv1-new", shift: "s1",
    start: slot + 2 * hour, end: slot + 2 * hour + 40 * MIN,
  });
  const after = h.s.db.read().value;
  assert.equal(after.calendar.visits["jv1-new"]?.status, "scheduled");
  assert.equal(after.warehouse.holds["jv1-new"]?.state, "held");
  assert.deepEqual(reconcile(after), []);
});

test("停水开始后退出保留当时的共用承诺与分摊，只取消尚未发生的入户项目", t => {
  const h = setupJoint({ count: 3, min: 2, stock: 5 });
  t.after(() => h.s.db.close());
  joinAll(h);
  h.s.act("joint.confirm-slot", desk, { group: h.groupId });
  scheduleAll(h);
  h.s.setTime(slot);
  h.s.act("joint.start", desk, { group: h.groupId });
  const signed = recordAndSignCommon(h, 9999, slot + MIN);
  assert.deepEqual(signed.allocation?.rows.map(r => r.cents), [3333, 3333, 3333]);

  // 停水已开始后 jh3 退出：其预约排在 80 分钟后，属于尚未发生的入户项目
  h.s.setTime(slot + 3 * MIN);
  const exited = h.s.act("joint.withdraw", h.houses[2]!.actor, {
    group: h.groupId, order: "jo3", reason: "临时不需要户内施工",
  }).value as WithdrawResult;
  assert.equal(exited.phase, "after-start");
  const state = h.s.db.read().value;
  assert.deepEqual(state.joints.jg!.started?.roster, ["jo1", "jo2", "jo3"]);
  assert.equal(state.joints.jg!.allocation?.rows.length, 3);
  assert.equal(state.joints.jg!.members.jo3!.status, "withdrawn-after-start");
  assert.equal(state.joints.jg!.members.jo3!.shareCents, 3333);
  assert.equal(state.calendar.visits.jv3!.status, "cancelled");
  assert.equal(state.warehouse.holds.jv3!.state, "released");
  assert.equal(state.calendar.visits.jv1!.status, "scheduled");
  assert.equal(state.calendar.visits.jv2!.status, "scheduled");

  // 退出户仍可查询当时参加的公共工作承诺与证据
  const view3 = jointDetail(h.s.db, "jg", h.houses[2]!.actor);
  const joint3 = view3.joint as {
    status: string; common: { signed?: number; evidence: unknown[] };
    allocation: { rows: Array<{ orderId: string; cents: number }> };
    me: { shareCents?: number; chargeInvoice?: string };
  };
  assert.equal(joint3.status, "signed");
  assert.ok(joint3.common?.signed);
  assert.equal(joint3.common?.evidence.length, 2);
  assert.equal(joint3.allocation.rows.find(r => r.orderId === "jo3")?.cents, 3333);
  assert.equal(joint3.me.shareCents, 3333);
  assert.ok(joint3.me.chargeInvoice);
  const myList = jointList(h.s.db, h.houses[2]!.actor);
  assert.equal(myList.groups.length, 1);

  // 其余两户正常完成自家施工
  completeHouse(h, h.houses[0]!, slot + 7 * MIN);
  completeHouse(h, h.houses[1]!, slot + 47 * MIN);

  // 三户的公共分摊账单（含已退出的 jo3）都可由财务独立结清
  const finalState = h.s.db.read().value;
  for (const i of [1, 2, 3]) {
    const order = "jo" + i;
    const invoiceId = finalState.joints.jg!.members[order]!.chargeInvoice!;
    const share = finalState.joints.jg!.members[order]!.shareCents!;
    pay(h.s, invoiceId, share, "pay-common-after-" + i);
  }
  pay(h.s, finalState.invoices.jo1!.id, 11200, "pay-private-after-1");
  pay(h.s, finalState.invoices.jo2!.id, 11200, "pay-private-after-2");

  const report = cashStatement(h.s.db, start - day, start + 10 * day, finance);
  assert.equal(report.totals.billed, 32399);
  assert.equal(report.totals.cash, 32399);
  assert.deepEqual(reconcile(h.s.db.read().value), []);
});

test("一户入户项目异议不阻断公共段一次性签收、其他户签收证据与结账", t => {
  const h = setupJoint({ count: 3, min: 2, stock: 6 });
  t.after(() => h.s.db.close());
  joinAll(h);
  h.s.act("joint.confirm-slot", desk, { group: h.groupId });
  scheduleAll(h);
  h.s.setTime(slot);
  h.s.act("joint.start", desk, { group: h.groupId });
  const signed = recordAndSignCommon(h, 10000, slot + MIN);
  assert.deepEqual(signed.allocation?.rows.map(r => r.cents), [3334, 3333, 3333]);

  // 公共段不可重复交付、不可重复签收
  assert.throws(() => h.s.act("joint.common.record", desk, {
    group: h.groupId, id: "common-2", scope: "重复公共段", costCents: 1, note: "x", evidence: [],
  }), { code: "COMMON_EXISTS" });
  const digest = h.s.db.read().value.joints.jg!.common!.recordDigest;
  assert.throws(() => h.s.act("joint.common.sign", desk, { group: h.groupId, digest }), { code: "COMMON_SIGNED" });

  completeHouse(h, h.houses[0]!, slot + 7 * MIN);
  completeHouse(h, h.houses[1]!, slot + 47 * MIN);
  completeHouse(h, h.houses[2]!, slot + 87 * MIN);

  // jo1 对自家材料项目发起收费异议
  h.s.setTime(slot + 3 * hour);
  h.s.act("claim.open", h.houses[0]!.actor, {
    order: "jo1", id: "claim-jo1-part", lineId: "part", kind: "charge",
    issue: "进水阀实际型号与报价不符", sha256: digest,
  });
  // 异议只暂缓 jo1 自家账单的材料净额；其公共分摊账单与其他户一切账务照常
  const jo1Private = h.s.db.read().value.invoices.jo1!;
  assert.throws(() => pay(h.s, jo1Private.id, 7701, "pay-jo1-too-much"), { code: "PAYMENT_LIMIT" });
  pay(h.s, jo1Private.id, 7700, "pay-jo1-private-partial");
  const jo1Common = h.s.db.read().value.invoices[h.s.db.read().value.joints.jg!.members.jo1!.chargeInvoice!]!;
  pay(h.s, jo1Common.id, 3334, "pay-jo1-common-despite-dispute");
  for (const i of [2, 3]) {
    const order = "jo" + i;
    pay(h.s, "jo" + i, 11200, "pay-private-jo" + i);
    const commonId = h.s.db.read().value.joints.jg!.members[order]!.chargeInvoice!;
    const share = h.s.db.read().value.joints.jg!.members[order]!.shareCents!;
    pay(h.s, commonId, share, "pay-common-jo" + i);
  }

  // 审核员认定冲减 1200，结案后 jo1 结清剩余
  h.s.act("claim.assess", reviewer, {
    claim: "claim-jo1-part", remedy: "refund", cents: 1200, note: "核对型号后部分冲减",
  });
  h.s.act("claim.resolve", reviewer, { claim: "claim-jo1-part", note: "已调整并告知住户" });
  pay(h.s, jo1Private.id, 2300, "pay-jo1-private-rest");

  const finalState = h.s.db.read().value;
  assert.equal(finalState.joints.jg!.allocation?.digest, signed.allocation?.digest);
  const dossier2 = finalDossier(h.s.db, "jo2", h.houses[1]!.actor);
  assert.equal(dossier2.joint?.common?.evidence.length, 2);
  assert.equal(dossier2.completion.accepted?.by.id, "jh2");
  assert.deepEqual(reconcile(finalState), []);

  const report = cashStatement(h.s.db, start - day, start + 10 * day, finance);
  // 原始出账：三户私有 33600 + 公共 10000；冲减 1200 后净收 42400
  assert.equal(report.totals.billed, 43600);
  assert.equal(report.totals.credits, 1200);
  assert.equal(report.totals.cash, 42400);
});

test("联合批次 HTTP 路由做角色鉴权、摘要校验与未知字段拦截", async t => {
  const h = setupJoint({ count: 1, min: 1 });
  const server = repairServer(h.s.db);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    h.s.db.close();
  });
  const root = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const headers = (actor: Actor): Record<string, string> => ({
    "x-repair-actor": actor.id,
    "x-repair-role": actor.role,
    "content-type": "application/json",
  });
  const created = await fetch(root + "/actions", {
    method: "POST",
    headers: headers(desk),
    body: JSON.stringify({
      kind: "joint.create", token: "http-joint-create",
      input: { id: "hg", building: "二号楼", area: "north", category: "pipe", start: slot, end: slot + hour, minHouseholds: 1, allocationMethod: "equal" },
    }),
  });
  assert.equal(created.status, 201);
  const list = await (await fetch(root + "/joints", { headers: headers(desk) })).json() as { groups: Array<{ id: string }> };
  assert.ok(list.groups.some(group => group.id === "hg"));
  assert.equal((await fetch(root + "/joints/hg", { headers: headers(desk) })).status, 200);
  const stranger: Actor = { id: "stranger", role: "customer" };
  assert.equal((await fetch(root + "/joints/hg", { headers: headers(stranger) })).status, 403);
  assert.equal((await fetch(root + "/joints/missing", { headers: headers(desk) })).status, 404);
  const history = await fetch(root + "/joints/hg/history", { headers: headers(desk) });
  assert.equal(history.status, 200);
  const rows = await history.json() as Array<{ kind: string }>;
  assert.ok(rows.some(row => row.kind === "joint.create"));
  const bad = await fetch(root + "/actions", {
    method: "POST",
    headers: headers(desk),
    body: JSON.stringify({
      kind: "joint.create", token: "http-joint-bad",
      input: { id: "hg2", building: "二号楼", area: "north", category: "pipe", start: slot, end: slot + hour, minHouseholds: 1, allocationMethod: "equal", unknown: true },
    }),
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, "INPUT");
});

test("兼容别名 group.* 与异名字段经 HTTP 走通同一联合流程，/groups 路由可用", async t => {
  const s = scenario();
  s.seed();
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "别名流程备料" });
  const customer: Actor = { id: "gah1", role: "customer" };
  s.act("order.open", customer, {
    id: "gao1", customer: customer.id, asset: "tap", category: "pipe", issue: "进水管",
    location: { area: "north", site: "五号楼", accessNote: "统一停水" },
  });
  const quote = s.act("quote.issue", desk, {
    order: "gao1", id: "gaq1", validUntil: start + day,
    selections: [{ code: "fit", quantity: 1, scope: "户内" }, { code: "part", quantity: 1, scope: "阀" }],
  }).value as Quote;
  s.act("quote.confirm", customer, { order: "gao1", quote: quote.id, digest: quote.digest });

  const server = repairServer(s.db);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    s.db.close();
  });
  const root = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const headers = (actor: Actor): Record<string, string> => ({
    "x-repair-actor": actor.id, "x-repair-role": actor.role, "content-type": "application/json",
  });
  const post = async (kind: string, actor: Actor, input: unknown, token: string) => {
    const res = await fetch(root + "/actions", { method: "POST", headers: headers(actor), body: JSON.stringify({ kind, token, input }) });
    const data = await res.json();
    assert.equal(res.status, 201, JSON.stringify(data));
    return data.value;
  };

  // 异名字段 + 嵌套窗口 + 同义计法
  const created = await post("group.create", desk, {
    id: "hg2", buildingName: "五号楼", areaCode: "north", category: "pipe",
    window: { start: slot, end: slot + hour }, minCount: 1, method: "average",
  }, "alias-create");
  assert.equal(created.status, "collecting");
  assert.equal(created.minHouseholds, 1);
  assert.equal(created.allocationMethod, "equal");
  const termsDigest = s.db.read().value.joints.hg2!.termsDigest;

  // 客户用 group.join + groupId/orderId/digest 别名确认
  await post("group.join", customer, { groupId: "hg2", orderId: "gao1", digest: termsDigest }, "alias-join");
  // 智能 group.confirm（无 order）→ 网点确认共用时段
  const confirmed = await post("group.confirm", desk, { groupId: "hg2" }, "alias-confirm");
  assert.equal(confirmed.status, "confirmed");
  // 异名字段安排入户：visitId/shiftId + 嵌套 window
  await post("group.schedule", desk, {
    groupId: "hg2", orderId: "gao1", visitId: "gav1", shiftId: "s1",
    window: { start: slot, end: slot + 40 * MIN },
  }, "alias-schedule");

  s.setTime(slot);
  await post("group.start", desk, { groupId: "hg2" }, "alias-start");
  const record = await post("group.common.record", tech, {
    groupId: "hg2", recordId: "gac1", scope: "公共段", cost: 8000, note: "一次交付",
    evidence: [{ evidenceId: "gace1", type: "after", sha: digest, description: "完工" }],
  }, "alias-record");
  assert.equal(record.costCents, 8000);
  const signed = await post("group.common.sign", desk, { groupId: "hg2", recordDigest: record.recordDigest }, "alias-sign");
  assert.equal(signed.status, "signed");
  assert.equal(signed.allocation.rows[0]?.cents, 8000);

  const detail = await (await fetch(root + "/groups/hg2", { headers: headers(customer) })).json() as {
    joint: { me: { shareCents: number }; common: { evidence: unknown[] } };
  };
  assert.equal(detail.joint.me.shareCents, 8000);
  assert.equal(detail.joint.common.evidence.length, 1);
  assert.deepEqual(reconcile(s.db.read().value), []);
});

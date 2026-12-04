/**
 * 联合上门动作的兼容别名层。
 *
 * 系统的规范动作名是 `joint.*`（见 src/service/actions.ts 与 README）。
 * 接入网关或早期调用方可能使用 `group.*`、`joint.open` 等命名，
 * 这里把常见字段别名与嵌套窗口归一化到规范输入，领域校验仍由
 * joint/group.ts 的 identifier/text/integer 规则统一执行。
 */

type Obj = Record<string, unknown>;

function asObject(value: unknown): Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Obj)
    : {};
}

function first(o: Obj, ...keys: string[]): unknown {
  for (const key of keys) {
    if (Object.hasOwn(o, key) && o[key] !== undefined && o[key] !== null) {
      return o[key];
    }
  }
  return undefined;
}

interface FlatWindow {
  start: unknown;
  end: unknown;
}

function windowOf(o: Obj): FlatWindow | undefined {
  const nested = first(o, "window", "shutoffWindow", "shutoff", "slotWindow");
  if (nested && typeof nested === "object") {
    const w = asObject(nested);
    const start = first(w, "start", "from", "begin", "startAt");
    const end = first(w, "end", "to", "finish", "endAt");
    if (start !== undefined && end !== undefined) {
      return { start, end };
    }
  }
  const start = first(o, "start", "windowStart", "shutoffStart", "startAt");
  const end = first(o, "end", "windowEnd", "shutoffEnd", "endAt");
  if (start !== undefined && end !== undefined) {
    return { start, end };
  }
  return undefined;
}

function groupRef(o: Obj): unknown {
  return first(o, "group", "groupId", "batch", "batchId", "joint", "jointId");
}

function orderRef(o: Obj): unknown {
  return first(o, "order", "orderId", "orderNo");
}

function reasonOf(o: Obj): unknown {
  return first(o, "reason", "why", "note", "remark");
}

export function normalizeJointCreate(raw: unknown): Record<string, unknown> {
  const o = asObject(raw);
  const location = asObject(first(o, "location", "place"));
  const w = windowOf(o) ?? { start: o.start, end: o.end };
  return {
    id: first(o, "id", "groupId", "batchId", "jointId") ?? "",
    building: first(o, "building", "buildingName", "site", "address") ?? first(location, "site", "building") ?? "",
    area: first(o, "area", "areaCode") ?? first(location, "area") ?? "",
    category: first(o, "category", "serviceCategory", "kind") ?? "",
    start: w.start,
    end: w.end,
    minHouseholds: first(o, "minHouseholds", "minCount", "minParticipants", "minimum", "min") ?? 1,
    allocationMethod: first(o, "allocationMethod", "method", "splitMethod", "shareMethod", "split") ?? "equal",
    plannedCostCents: first(o, "plannedCostCents", "plannedCost", "estimatedCostCents", "estimatedCost"),
  };
}

export function normalizeJointJoin(raw: unknown): Record<string, unknown> {
  const o = asObject(raw);
  return {
    group: groupRef(o) ?? "",
    order: orderRef(o) ?? "",
    digest: first(o, "digest", "termsDigest", "confirmDigest", "terms") ?? "",
  };
}

export function normalizeJointGroupKey(raw: unknown): Record<string, unknown> {
  const o = asObject(raw);
  return { group: groupRef(o) ?? "" };
}

export function normalizeJointSchedule(raw: unknown): Record<string, unknown> {
  const o = asObject(raw);
  const w = windowOf(o) ?? { start: o.start, end: o.end };
  return {
    group: groupRef(o) ?? "",
    order: orderRef(o) ?? "",
    id: first(o, "id", "visitId", "visit", "bookingId") ?? "",
    shift: first(o, "shift", "shiftId", "rosterId") ?? "",
    start: w.start,
    end: w.end,
  };
}

export function normalizeJointCommonRecord(raw: unknown): Record<string, unknown> {
  const o = asObject(raw);
  const evidenceRaw = Array.isArray(o.evidence) ? o.evidence : [];
  return {
    group: groupRef(o) ?? "",
    id: first(o, "id", "recordId", "segmentId") ?? "",
    scope: first(o, "scope", "workScope", "description", "segmentScope") ?? "",
    costCents: first(o, "costCents", "cost", "commonCostCents", "amountCents", "costAmount") ?? 0,
    note: first(o, "note", "remark", "description") ?? "",
    evidence: evidenceRaw.map(item => {
      const e = asObject(item);
      return {
        id: first(e, "id", "evidenceId") ?? "",
        kind: first(e, "kind", "type") ?? "",
        sha256: first(e, "sha256", "digest", "sha", "hash") ?? "",
        note: first(e, "note", "description") ?? "",
      };
    }),
  };
}

export function normalizeJointSign(raw: unknown): Record<string, unknown> {
  const o = asObject(raw);
  return {
    group: groupRef(o) ?? "",
    digest: first(o, "digest", "recordDigest", "signDigest", "signature") ?? "",
  };
}

export function normalizeJointWithdraw(raw: unknown): Record<string, unknown> {
  const o = asObject(raw);
  return { group: groupRef(o) ?? "", order: orderRef(o) ?? "", reason: reasonOf(o) ?? "" };
}

export function normalizeJointCancel(raw: unknown): Record<string, unknown> {
  const o = asObject(raw);
  return { group: groupRef(o) ?? "", reason: reasonOf(o) ?? "" };
}

export function normalizeJointBill(raw: unknown): Record<string, unknown> {
  const o = asObject(raw);
  return { group: groupRef(o) ?? "", order: orderRef(o) };
}

/** 智能确认：带 order 的确认视为住户确认条款（joint.join），否则视为网点确认共用时段（joint.confirm-slot）。 */
export function normalizeSmartConfirm(raw: unknown): { target: "joint.join" | "joint.confirm-slot"; input: Record<string, unknown> } {
  const o = asObject(raw);
  if (orderRef(o) !== undefined) {
    return { target: "joint.join", input: normalizeJointJoin(raw) };
  }
  return { target: "joint.confirm-slot", input: normalizeJointGroupKey(raw) };
}

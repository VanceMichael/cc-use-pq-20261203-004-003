import { identifier, requireRule, role } from "../domain/shared.js";
import type { Actor } from "../domain/shared.js";
import type { Ledger } from "../persistence/database.js";
import type { State } from "../persistence/state.js";
import { customerJointView, staffJointSummary } from "./group.js";
import type { JointGroup } from "./group.js";

function technicianAssigned(state: State, group: JointGroup, actor: Actor): boolean {
  return Object.values(group.members).some(member =>
    member.visitId !== undefined && state.calendar.visits[member.visitId]?.employee === actor.id)
    || Boolean(
      group.common?.recorded.by.id === actor.id ||
      group.common?.evidence.some(item => item.by.id === actor.id),
    );
}

export function jointList(ledger: Ledger, actor: Actor) {
  const { revision, value: state } = ledger.read();
  const groups = Object.values(state.joints).sort(
    (a, b) => a.created.at - b.created.at || a.id.localeCompare(b.id),
  );
  if (actor.role === "customer") {
    return {
      revision,
      groups: groups
        .filter(group => Object.values(group.members).some(member => member.customer === actor.id))
        .map(group => customerJointView(group, actor.id)),
    };
  }
  role(actor, "desk", "reviewer", "finance", "technician");
  if (actor.role === "technician") {
    return {
      revision,
      groups: groups.filter(group => technicianAssigned(state, group, actor)).map(staffJointSummary),
    };
  }
  return { revision, groups: groups.map(group => staffJointSummary(group)) };
}

export function jointDetail(ledger: Ledger, id: string, actor: Actor) {
  const { revision, value: state } = ledger.read();
  const group = state.joints[identifier(id, "联合批次号")];
  requireRule(group !== undefined, "NOT_FOUND", "联合批次不存在", 404);
  if (actor.role === "customer") {
    requireRule(
      Object.values(group.members).some(member => member.customer === actor.id),
      "OWNER",
      "当前身份不能读取该联合批次",
      403,
    );
    return { revision, joint: customerJointView(group, actor.id) };
  }
  if (actor.role === "technician") {
    requireRule(technicianAssigned(state, group, actor), "ASSIGNMENT", "当前技师未参与该联合批次", 403);
    return { revision, joint: group };
  }
  role(actor, "desk", "reviewer", "finance");
  return { revision, joint: group };
}

export function jointJournal(ledger: Ledger, id: string, after: number, limit: number, actor: Actor) {
  const { value: state } = ledger.read();
  const group = state.joints[identifier(id, "联合批次号")];
  requireRule(group !== undefined, "NOT_FOUND", "联合批次不存在", 404);
  if (actor.role === "customer") {
    requireRule(
      Object.values(group.members).some(member => member.customer === actor.id),
      "OWNER",
      "当前身份不能读取联合批次历史",
      403,
    );
  } else if (actor.role === "technician") {
    requireRule(technicianAssigned(state, group, actor), "ASSIGNMENT", "当前技师未参与该联合批次", 403);
  } else {
    role(actor, "desk", "reviewer", "finance");
  }
  return ledger.history(after, limit, id);
}

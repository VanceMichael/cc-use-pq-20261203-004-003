import type { Catalog } from "../offer/catalog.js";
import type { QuoteBook } from "../offer/quotes.js";
import type { OrderBook } from "../intake/orders.js";
import type { Calendar } from "../dispatch/calendar.js";
import type { Warehouse } from "../dispatch/materials.js";
import type { EvidenceBook } from "../field/evidence.js";
import type { FieldBook } from "../field/work.js";
import type { InvoiceBook } from "../settlement/invoice.js";
import type { ClaimBook } from "../aftercare/claims.js";
import type { JointBook } from "../joint/group.js";

export interface State {
  catalog: Catalog;
  orders: OrderBook;
  quotes: QuoteBook;
  calendar: Calendar;
  warehouse: Warehouse;
  evidence: EvidenceBook;
  field: FieldBook;
  invoices: InvoiceBook;
  claims: ClaimBook;
  joints: JointBook;
}

export function emptyState(): State {
  return {
    catalog: {},
    orders: {},
    quotes: {},
    calendar: { shifts: {}, visits: {} },
    warehouse: { counts: {}, holds: {}, movements: [] },
    evidence: {},
    field: { actual: {}, completion: {} },
    invoices: {},
    claims: {},
    joints: {},
  };
}

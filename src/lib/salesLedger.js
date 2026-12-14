/**
 * Cómo se leen las ventas para el cierre (descarga a Excel):
 *
 * - «Valor venta»: lo vendido, por producto y categoría. Un pedido se vende el día que se
 *   entrega (o se fía), nunca el día del anticipo: así un pedido no se cuenta dos veces.
 * - «Valor recaudado»: la plata que entró a caja en ese movimiento, con su medio de pago.
 *   Suma exactamente lo mismo que el cierre de caja (mismos pagos, mismos métodos).
 *
 * Tipos de movimiento:
 *   Venta                      venta normal de la caja (venta y recaudo el mismo día)
 *   Anticipo                   plata recibida por un pedido aún no vendido (venta 0)
 *   Entrega de pedido          los productos del pedido el día que se entrega (recaudo 0)
 *   Saldo de pedido            lo que se cobró al entregar (venta 0)
 *   Abono crédito              pago de algo fiado: se cuenta como venta cuando se paga,
 *                              porque fiar no deja registro de venta
 *   Anticipo de pedido fiado   anticipo de un pedido que luego se entregó fiado: es parte del
 *                              pago de lo fiado, así que cuenta como venta (igual que un abono)
 *
 * Todo se calcula al descargar, así que los pedidos y anticipos ya registrados salen bien.
 */
import { formatCurrency, toDate } from "./format";
import { endOfDay, startOfDay } from "./dates";
import { DELIVERY_LINE_ID, DEPOSIT_TX_TYPE } from "./orders";

export const MOVEMENT = {
    SALE: "Venta",
    DEPOSIT: "Anticipo",
    DEPOSIT_CREDIT: "Anticipo de pedido fiado",
    DELIVERY: "Entrega de pedido",
    BALANCE: "Saldo de pedido",
    ABONO: "Abono crédito",
};

const money = (n) => formatCurrency(n).replace(/ /g, " ");
const shortDate = (d) => toDate(d).toLocaleDateString("es-CO");
const lineValue = (i) => Number(i.subtotal ?? (i.price || 0) * (i.cartQuantity || 1)) || 0;

/** Pagos tal como los cuenta el cierre de caja. */
export function paymentsIn(t) {
    const pays = t.payments?.length ? t.payments : [{ method: t.paymentMethod || "Efectivo", amount: t.total || 0 }];
    return pays.map((p) => ({ method: p.method || "Otro", amount: Number(p.amount) || 0 }));
}

/** Categoría de un producto vendido (con la categoría actual del producto). */
export function categoryResolver(products = [], categories = []) {
    const productById = Object.fromEntries(products.map((p) => [p.id, p]));
    const catById = Object.fromEntries(categories.map((c) => [c.id, c.name]));
    return (item) => (item?.id === DELIVERY_LINE_ID ? "Domicilio" : catById[productById[item?.id]?.categoryId] || "Sin categoría");
}

export const movementKindOf = (t) => (t.type === DEPOSIT_TX_TYPE ? "anticipo" : t.type === "abono" ? "abono" : t.orderId ? "order" : "sale");

/** Pedido entregado fiado (se creó crédito y no hubo cobro en caja). */
const deliveredOnCredit = (order) => order?.status === "delivered" && Boolean(order.loanId) && !order.txId;

/** Productos del pedido con su valor (el domicilio como una línea más). */
function orderLines(order) {
    const lines = (order.items || []).map((i) => ({ id: i.id, name: i.name, cartQuantity: i.cartQuantity || 0, value: lineValue(i) }));
    const fee = Number(order.deliveryFee) || 0;
    if (fee > 0) lines.push({ id: DELIVERY_LINE_ID, name: "Domicilio", cartQuantity: 1, value: fee });
    return lines;
}

/** "2× Chips (Panadería), 1× Torta (Pastelería) · Total $ 35.000 · Entrega 17/11/2026 · Entregado el 17/11/2026" */
export function orderDetail(order, categoryOf) {
    if (!order) return "Pedido no encontrado";
    const lines = orderLines(order);
    const parts = lines.map((l) => (l.id === DELIVERY_LINE_ID ? `Domicilio ${money(l.value)}` : `${l.cartQuantity}× ${l.name} (${categoryOf(l)})`));
    const total = lines.reduce((s, l) => s + l.value, 0);
    const due = order.dueDate ? order.dueDate.split("-").reverse().join("/") : "";
    const status =
        order.status === "delivered"
            ? `Entregado el ${shortDate(order.deliveredAt)}${deliveredOnCredit(order) ? " (fiado)" : ""}`
            : order.status === "cancelled"
              ? `Cancelado el ${shortDate(order.cancelledAt)} (anticipo devuelto)`
              : order.status === "ready"
                ? "Listo, sin entregar"
                : "Pendiente de entrega";
    return [parts.join(", "), `Total ${money(total)}`, due && `Entrega ${due}`, status].filter(Boolean).join(" · ");
}

/** Qué parte de cada producto cubre este anticipo (los anticipos se aplican en orden). */
function depositPortions(order, t) {
    const deposits = order.deposits || [];
    const amount = Number(t.total) || 0;
    let idx = -1;
    let best = Infinity;
    deposits.forEach((d, i) => {
        if (Number(d.amount) !== amount) return;
        const gap = Math.abs(toDate(d.date) - toDate(t.date));
        if (gap < best) {
            best = gap;
            idx = i;
        }
    });
    let skip = idx > 0 ? deposits.slice(0, idx).reduce((s, d) => s + (Number(d.amount) || 0), 0) : 0;
    let left = amount;
    const portions = [];
    for (const line of orderLines(order)) {
        if (left <= 0) break;
        const free = Math.max(0, line.value - skip);
        skip = Math.max(0, skip - line.value);
        const take = Math.min(free, left);
        if (take > 0) portions.push({ line, amount: take });
        left -= take;
    }
    return { portions, extra: left };
}

/**
 * Movimientos de una transacción: una entrada por producto y, cuando hace falta, una por pago.
 * Cada entrada: { kind, name, category, item, value, collected, method, detail, productRow }.
 * `productRow` = fila de producto (lleva las columnas de siempre); las demás son filas de dinero.
 */
export function txMovements(t, { categoryOf = () => "Sin categoría", ordersById = {} } = {}) {
    const kind = movementKindOf(t);
    const pays = paymentsIn(t);
    const paid = pays.filter((p) => p.amount !== 0);
    const out = [];

    if (kind === "anticipo") {
        const order = ordersById[t.orderId];
        const detail = orderDetail(order, categoryOf);
        const method = pays[0]?.method || "Efectivo";
        const collected = pays.reduce((s, p) => s + p.amount, 0);
        if (deliveredOnCredit(order)) {
            const { portions, extra } = depositPortions(order, t);
            portions.forEach(({ line, amount }, i) =>
                out.push({ kind: MOVEMENT.DEPOSIT_CREDIT, name: line.name, category: categoryOf(line), item: null, value: amount, collected: amount, method, detail, productRow: i === 0 })
            );
            if (extra > 0) out.push({ kind: MOVEMENT.DEPOSIT, name: "Anticipo (excedente)", category: "", item: null, value: 0, collected: extra, method, detail, productRow: true });
            if (out.length) return out;
        }
        return [{ kind: MOVEMENT.DEPOSIT, name: "Anticipo", category: "", item: null, value: 0, collected, method, detail, productRow: true }];
    }

    const label = kind === "order" ? MOVEMENT.DELIVERY : kind === "abono" ? MOVEMENT.ABONO : MOVEMENT.SALE;
    const items = t.items || [];
    items.forEach((item) => out.push({ kind: label, name: item.name, category: categoryOf(item), item, value: lineValue(item), collected: 0, method: "", detail: "", productRow: true }));

    if (kind === "order") {
        // La entrega vende los productos; la plata que entra es solo el saldo.
        const order = ordersById[t.orderId];
        const sold = out.reduce((s, m) => s + m.value, 0);
        const detail = [order ? orderDetail(order, categoryOf) : "", `Valor pedido ${money(sold)} · anticipo ${money(t.prepaid || 0)} · saldo cobrado ${money(t.total || 0)}`].filter(Boolean).join(" · ");
        if (out.length) out[0].detail = detail;
        paid.forEach((p) => out.push({ kind: MOVEMENT.BALANCE, name: "Saldo del pedido", category: "", item: null, value: 0, collected: p.amount, method: p.method, detail, productRow: false }));
        return out;
    }

    if (paid.length > 1) {
        // Pago dividido: una fila de dinero por cada medio de pago.
        paid.forEach((p) => out.push({ kind: label, name: `Pago con ${p.method}`, category: "", item: null, value: 0, collected: p.amount, method: p.method, detail: "", productRow: false }));
        return out;
    }

    // Un solo medio: cada producto recauda su valor; el redondeo se ajusta en la última fila.
    const method = pays[0]?.method || "Efectivo";
    const amount = paid[0]?.amount || 0;
    out.forEach((m) => {
        m.collected = m.value;
        m.method = method;
    });
    const diff = amount - out.reduce((s, m) => s + m.collected, 0);
    if (diff !== 0) {
        if (out.length) out[out.length - 1].collected += diff;
        else out.push({ kind: label, name: "Pago", category: "", item: null, value: 0, collected: diff, method, detail: "", productRow: true });
    }
    return out;
}

const add = (map, key, n) => {
    if (!n) return;
    map.set(key, (map.get(key) || 0) + n);
};

/**
 * Totales para la hoja «Resumen»: ventas por categoría, recaudo por medio y por tipo,
 * y en qué quedaron los anticipos (pendientes al cierre del periodo, cancelados, de antes).
 */
export function salesSummary(txs, { categoryOf = () => "Sin categoría", ordersById = {}, range = [null, null], now = new Date() } = {}) {
    const byCategory = new Map();
    const byMethod = new Map();
    const byKind = new Map();
    let sold = 0;
    let collected = 0;
    const end = range[1] ? endOfDay(range[1]) : now;
    const start = range[0] ? startOfDay(range[0]) : null;
    const deposits = { received: 0, pending: 0, delivered: 0, cancelled: 0, unknown: 0, previous: 0 };

    for (const t of txs) {
        for (const m of txMovements(t, { categoryOf, ordersById })) {
            add(byCategory, m.category || "Sin categoría", m.value);
            add(byMethod, m.method || "Otro", m.collected);
            add(byKind, m.kind, m.collected);
            sold += m.value;
            collected += m.collected;
        }
        const kind = movementKindOf(t);
        if (kind === "anticipo") {
            const amount = paymentsIn(t).reduce((s, p) => s + p.amount, 0);
            const order = ordersById[t.orderId];
            deposits.received += amount;
            if (!order) deposits.unknown += amount;
            else if (order.status === "cancelled" && toDate(order.cancelledAt) <= end) deposits.cancelled += amount;
            else if (order.status === "delivered" && toDate(order.deliveredAt) <= end) deposits.delivered += amount;
            else deposits.pending += amount;
        } else if (kind === "order" && start) {
            // Anticipos recibidos antes del periodo que se aplicaron a una entrega de este periodo.
            const order = ordersById[t.orderId];
            const before = (order?.deposits || []).filter((d) => toDate(d.date) < start).reduce((s, d) => s + (Number(d.amount) || 0), 0);
            deposits.previous += order ? Math.min(before, t.prepaid || before) : 0;
        }
    }
    const sorted = (map) => [...map].sort((a, b) => b[1] - a[1]);
    return { byCategory: sorted(byCategory), byMethod: sorted(byMethod), byKind: sorted(byKind), sold, collected, deposits };
}

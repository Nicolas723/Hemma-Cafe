import { describe, expect, it } from "vitest";
import { MOVEMENT, categoryResolver, salesSummary, txMovements } from "../salesLedger";
import { closingPeriod } from "../closing";
import { salesDetailSheet, salesResumenSheet } from "../exports";

// Catálogo: Chips (Panadería) y Torta (Pastelería).
const products = [
    { id: "chips", categoryId: "pan" },
    { id: "torta", categoryId: "pas" },
    { id: "cafe", categoryId: "beb" },
];
const categories = [
    { id: "pan", name: "Panadería" },
    { id: "pas", name: "Pastelería" },
    { id: "beb", name: "Bebidas" },
];
const categoryOf = categoryResolver(products, categories);
const at = (m, d, h = 10) => new Date(2026, m - 1, d, h);

// Pedido de $35.000: 2 chips ($15.000) + 1 torta ($20.000).
const orderItems = [
    { id: "chips", name: "Chips", price: 7500, cartQuantity: 2, subtotal: 15000 },
    { id: "torta", name: "Torta", price: 20000, cartQuantity: 1, subtotal: 20000 },
];
const order = (id, deposits, extra = {}) => ({ id, customerName: "Mauricio", dueDate: "2026-11-17", items: orderItems, deposits, status: "delivered", deliveredAt: at(11, 17, 12), txId: `tx-${id}`, ...extra });

// Lo que guarda la app: anticipo (sin productos) y entrega (productos completos, total = saldo cobrado).
const deposit = (orderId, amount, date, method = "Efectivo") => ({ id: `dep-${orderId}-${amount}`, type: "anticipo", orderId, date, total: amount, paymentMethod: method, payments: [{ method, amount }], items: [], customerName: "Mauricio", notes: "Anticipo pedido de Mauricio para el 17/11/2026" });
const delivery = (orderId, prepaid, date, method = "Nequi") => {
    const charged = 35000 - prepaid;
    return {
        id: `tx-${orderId}`,
        orderId,
        date,
        total: charged,
        ...(prepaid ? { prepaid } : {}),
        paymentMethod: method,
        payments: [{ method, amount: charged }],
        customerName: "Mauricio",
        notes: `(Pedido${prepaid ? ` · anticipo $ ${prepaid}` : ""})`,
        items: orderItems.map((i) => ({ ...i, originalPrice: i.price, discount: 0 })),
    };
};
const sale = (date, items, payments) => ({ id: `s-${+date}`, date, total: payments.reduce((s, p) => s + p.amount, 0), paymentMethod: payments[0].method, payments, items, customerName: "General" });

const sum = (list, key) => list.reduce((s, x) => s + (x[key] || 0), 0);
const allMoves = (txs, ordersById) => txs.flatMap((t) => txMovements(t, { categoryOf, ordersById }));
const byCategory = (moves) => moves.reduce((m, x) => ({ ...m, [x.category]: (m[x.category] || 0) + x.value }), {});

describe("pedidos y anticipos en el Excel de ventas", () => {
    it("anticipo parcial: el anticipo es recaudo (venta 0) y la entrega vende todo y recauda el saldo", () => {
        const o = order("o1", [{ amount: 10000, method: "Efectivo", date: at(11, 5).toISOString() }]);
        const txs = [deposit("o1", 10000, at(11, 5)), delivery("o1", 10000, at(11, 17))];
        const moves = allMoves(txs, { o1: o });
        const dep = moves.filter((m) => m.kind === MOVEMENT.DEPOSIT);
        expect(dep).toHaveLength(1);
        expect(dep[0]).toMatchObject({ value: 0, collected: 10000, method: "Efectivo" });
        expect(dep[0].detail).toContain("2× Chips (Panadería), 1× Torta (Pastelería)");
        expect(moves.filter((m) => m.kind === MOVEMENT.DELIVERY).map((m) => [m.value, m.collected])).toEqual([[15000, 0], [20000, 0]]);
        expect(moves.filter((m) => m.kind === MOVEMENT.BALANCE).map((m) => [m.value, m.collected, m.method])).toEqual([[0, 25000, "Nequi"]]);
        expect(sum(moves, "value")).toBe(35000); // el pedido se vende una sola vez
        expect(sum(moves, "collected")).toBe(35000); // 10.000 del anticipo + 25.000 del saldo
        expect(byCategory(moves)).toMatchObject({ Panadería: 15000, Pastelería: 20000 });
    });

    it("anticipo total: la entrega no recauda nada y no deja fila de saldo en $0", () => {
        const o = order("o2", [{ amount: 35000, method: "Efectivo", date: at(11, 5).toISOString() }]);
        const del = delivery("o2", 35000, at(11, 17));
        del.payments = [{ method: "Efectivo", amount: 0 }]; // así lo guarda la caja cuando no hay saldo
        const moves = allMoves([deposit("o2", 35000, at(11, 5)), del], { o2: o });
        expect(moves.some((m) => m.kind === MOVEMENT.BALANCE)).toBe(false);
        expect(sum(moves, "value")).toBe(35000);
        expect(sum(moves, "collected")).toBe(35000);
    });

    it("pedido sin anticipo: se paga todo al entregar", () => {
        const o = order("o3", []);
        const moves = allMoves([delivery("o3", 0, at(11, 17))], { o3: o });
        expect(sum(moves, "value")).toBe(35000);
        expect(moves.filter((m) => m.kind === MOVEMENT.BALANCE).map((m) => m.collected)).toEqual([35000]);
        expect(byCategory(moves)).toMatchObject({ Panadería: 15000, Pastelería: 20000 });
    });

    it("anticipo en octubre y entrega en noviembre: cada mes cuenta lo suyo", () => {
        const o = order("o4", [{ amount: 15000, method: "Efectivo", date: at(10, 28).toISOString() }], { deliveredAt: at(11, 3, 12) });
        const dep = deposit("o4", 15000, at(10, 28));
        const del = delivery("o4", 15000, at(11, 3));
        const ordersById = { o4: o };

        const octubre = salesSummary([dep], { categoryOf, ordersById, range: [at(10, 1), at(10, 31)] });
        expect(octubre.sold).toBe(0); // en octubre no hubo venta
        expect(octubre.collected).toBe(15000); // pero sí entró la plata del anticipo
        expect(octubre.deposits.pending).toBe(15000); // al 31 de octubre el pedido no se había entregado

        const noviembre = salesSummary([del], { categoryOf, ordersById, range: [at(11, 1), at(11, 30)] });
        expect(noviembre.sold).toBe(35000); // la venta completa, una sola vez
        expect(noviembre.collected).toBe(20000); // solo el saldo
        expect(noviembre.deposits.previous).toBe(15000); // anticipo de octubre aplicado a esta entrega
        expect(Object.fromEntries(noviembre.byCategory)).toEqual({ Panadería: 15000, Pastelería: 20000 });
    });

    it("«Valor recaudado» suma lo mismo que el cierre de caja, también por medio de pago", () => {
        const o = order("o1", [{ amount: 10000, method: "Efectivo", date: at(11, 17, 8).toISOString() }]);
        const txs = [
            deposit("o1", 10000, at(11, 17, 8)),
            delivery("o1", 10000, at(11, 17, 12)),
            sale(at(11, 17, 9), [{ id: "cafe", name: "Café", cartQuantity: 2, subtotal: 6000 }, { id: "chips", name: "Chips", cartQuantity: 1, subtotal: 7500 }], [{ method: "Efectivo", amount: 5000 }, { method: "Nequi", amount: 8500 }]),
            sale(at(11, 17, 10), [{ id: "cafe", name: "Café", cartQuantity: 1, subtotal: 3333 }, { id: "cafe", name: "Café", cartQuantity: 1, subtotal: 3333 }], [{ method: "Tarjeta", amount: 6667 }]),
            { id: "ab", type: "abono", date: at(11, 17, 11), total: 4000, payments: [{ method: "Efectivo", amount: 4000 }], items: [{ id: "torta", name: "Abono a Torta", partial: true, cartQuantity: 0, subtotal: 4000 }] },
        ];
        const cierre = closingPeriod({ transactions: txs, since: at(11, 17, 0) });
        const s = salesSummary(txs, { categoryOf, ordersById: { o1: o } });
        expect(s.collected).toBe(cierre.expected);
        expect(Object.fromEntries(s.byMethod)).toEqual(cierre.byMethod);
        // Pago dividido: la venta va por producto y la plata por medio de pago, sin duplicar.
        expect(s.sold).toBe(35000 + 13500 + 6666 + 4000);
    });

    it("anticipo de un pedido que se entregó fiado: es parte del pago de lo fiado (cuenta como venta, por categoría)", () => {
        const o = order("o5", [{ amount: 20000, method: "Efectivo", date: at(11, 5).toISOString() }], { txId: undefined, loanId: "loan-1" });
        const moves = txMovements(deposit("o5", 20000, at(11, 5)), { categoryOf, ordersById: { o5: o } });
        expect(moves.map((m) => [m.kind, m.category, m.value, m.collected])).toEqual([
            [MOVEMENT.DEPOSIT_CREDIT, "Panadería", 15000, 15000],
            [MOVEMENT.DEPOSIT_CREDIT, "Pastelería", 5000, 5000],
        ]);
    });

    it("el Excel conserva las columnas de siempre y agrega las nuevas al final", () => {
        const o = order("o1", [{ amount: 10000, method: "Efectivo", date: at(11, 5).toISOString() }]);
        const txs = [deposit("o1", 10000, at(11, 5)), delivery("o1", 10000, at(11, 17))];
        const sheet = salesDetailSheet(txs, { products, categories, ordersById: { o1: o } });
        const headers = sheet.columns.map((c) => c.header);
        expect(headers.slice(0, 15)).toEqual(["Fecha", "Hora", "Tipo", "Vendedor", "Cliente", "Producto", "Categoría", "Precio original", "Cantidad", "Descuento", "Subtotal", "Total venta", "Pago 1", "Pago 2", "Notas"]);
        expect(headers.slice(15)).toEqual(["Tipo de movimiento", "Valor venta", "Valor recaudado", "Medio de pago (recaudo)", "Detalle pedido"]);
        // Las columnas viejas suman igual que antes (Subtotal = 10.000 + 35.000; Total venta = 10.000 + 25.000).
        expect(sum(sheet.rows, "subtotal")).toBe(45000);
        expect(sum(sheet.rows, "total")).toBe(35000);
        expect(sum(sheet.rows, "valorVenta")).toBe(35000);
        expect(sum(sheet.rows, "valorRecaudado")).toBe(35000);
        expect(sheet.rows.map((r) => r.movimiento)).toEqual(["Anticipo", "Entrega de pedido", "Entrega de pedido", "Saldo de pedido"]);

        const resumen = salesResumenSheet(txs, { products, categories, ordersById: { o1: o }, range: [at(11, 1), at(11, 30)] });
        const value = (re) => resumen.rows.find((r) => re.test(r.concepto))?.valor;
        expect(value(/Total ventas/)).toBe(35000);
        expect(value(/Total recaudado/)).toBe(35000);
        expect(value(/Anticipos recibidos en el periodo/)).toBe(10000);
        expect(value(/no estaban entregados/)).toBe(0);
    });
});

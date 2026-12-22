import { z } from "zod";
import { NOT_FOUND, ToolError } from "../domain/errors.js";
import { id, patchText } from "../domain/sanitize.js";
import { ENUMS } from "../limits.js";
import { defineTool } from "../mcp/tool.js";
const FAILURES = {
    datos: "Revisa los datos del gasto.",
    fecha: "La fecha del gasto no es válida.",
    fecha_futura: "Un gasto pagado no puede tener fecha futura. Regístralo como pendiente.",
    valor: "El valor del gasto no es válido.",
    concepto: "El concepto necesita entre 3 y 160 caracteres.",
    largo: "Uno de los textos es demasiado largo.",
    no_encontrado: NOT_FOUND
};
const bogotaDay = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota", year: "numeric", month: "2-digit", day: "2-digit" });
const total = (rows) => rows.reduce((sum, row) => sum + row.amount_cents, 0) / 100;
const sameText = (a, b) => a.trim().toLocaleLowerCase("es") === b.trim().toLocaleLowerCase("es");
async function accountingOf(db, classroomId) {
    const { data, error } = await db.rpc("classroom_accounting", { room: classroomId });
    if (error || !data)
        throw new ToolError("No pudimos leer los gastos del aula.");
    return data;
}
export const listExpenses = defineTool({
    name: "list_expenses",
    title: "Gastos del aula",
    description: "Lista los gastos registrados en Contabilidad, con el total pagado y pendiente, y lo pagado al equipo de ventas (se suma solo, no es un gasto registrado). Filtra por fechas, estado o categoría.",
    level: "comercio",
    readOnly: true,
    input: z.object({
        classroom_id: id("Aula"),
        from: z.iso.date().optional().describe("Desde, AAAA-MM-DD"),
        to: z.iso.date().optional().describe("Hasta, AAAA-MM-DD"),
        status: z.enum(ENUMS.expenseStatus).optional(),
        category: z.enum(ENUMS.expenseCategory).optional(),
        limit: z.number().int().min(1).max(200).default(50)
    }),
    async run({ db, currency }, input) {
        const accounting = await accountingOf(db, input.classroom_id);
        const within = (day) => (!input.from || day >= input.from) && (!input.to || day <= input.to);
        const rows = accounting.expenses.filter((row) => within(row.spent_on) && (!input.status || row.status === input.status) && (!input.category || row.category === input.category));
        return {
            total: rows.length,
            currency,
            paid: total(rows.filter((row) => row.status === "pagado")),
            pending: total(rows.filter((row) => row.status === "pendiente")),
            team_paid: total(accounting.payouts.filter((row) => within(row.paid_on))),
            team_owed_today: accounting.team_owed_cents / 100,
            expenses: rows.slice(0, input.limit).map((row) => ({
                expense_id: row.id,
                date: row.spent_on,
                concept: row.concept,
                amount: row.amount_cents / 100,
                category: row.category,
                status: row.status,
                payment_method: row.payment_method,
                supplier: row.supplier,
                document: row.document,
                note: row.note
            }))
        };
    }
});
export const saveExpense = defineTool({
    name: "save_expense",
    title: "Registrar o editar un gasto",
    description: "Registra un gasto en Contabilidad o edita uno con expense_id (solo cambia lo que envíes). Para registrar hacen falta concept, amount y category; sin fecha usa hoy y sin estado queda pagado. Antes de guardar, muestra concepto, valor, fecha y categoría y confirma con la persona; no inventes datos. No registres pagos al equipo de ventas ni comisiones de Wompi o Bold: se descuentan solos.",
    level: "comercio",
    readOnly: false,
    input: z
        .object({
        classroom_id: id("Aula"),
        expense_id: id("Gasto a editar").optional(),
        concept: patchText(160, "En qué se gastó"),
        amount: z.number().int().min(1).max(1_000_000_000).optional().describe("Valor en pesos, sin decimales"),
        category: z.enum(ENUMS.expenseCategory).optional(),
        date: z.iso.date().optional().describe("Día del pago, o de vencimiento si está pendiente (AAAA-MM-DD)"),
        status: z.enum(ENUMS.expenseStatus).optional(),
        payment_method: z.enum(ENUMS.expenseMethod).optional().describe("billetera = Nequi, Daviplata u otra"),
        supplier: patchText(120, "Proveedor"),
        document: patchText(80, "Número de factura o comprobante"),
        note: patchText(500, "Nota"),
        allow_duplicate: z.boolean().default(false).describe("true solo si la persona confirmó que es otro gasto igual")
    })
        .refine((input) => input.expense_id || (input.concept && input.amount && input.category), {
        error: "Para registrar un gasto indica concept, amount y category."
    }),
    async run({ db, currency }, input) {
        const { expenses } = await accountingOf(db, input.classroom_id);
        const current = input.expense_id ? expenses.find((row) => row.id === input.expense_id) : undefined;
        if (input.expense_id && !current)
            throw new ToolError(NOT_FOUND);
        const pick = (next, before) => (next === undefined ? (before ?? "") : (next ?? ""));
        const row = {
            concept: pick(input.concept, current?.concept),
            amount_cents: input.amount === undefined ? (current?.amount_cents ?? 0) : input.amount * 100,
            category: input.category ?? current?.category ?? "otros",
            spent_on: input.date ?? current?.spent_on ?? bogotaDay.format(new Date()),
            status: input.status ?? current?.status ?? "pagado",
            payment_method: input.payment_method ?? current?.payment_method ?? "transferencia",
            supplier: pick(input.supplier, current?.supplier),
            document: pick(input.document, current?.document),
            note: pick(input.note, current?.note)
        };
        const repeated = expenses.some((item) => item.spent_on === row.spent_on && item.amount_cents === row.amount_cents && sameText(item.concept, row.concept));
        if (!current && repeated && !input.allow_duplicate) {
            throw new ToolError("Ya hay un gasto con el mismo concepto, valor y fecha.", "Pregunta a la persona si es otro gasto; si lo es, repite con allow_duplicate=true.");
        }
        const { data, error } = await db.rpc("classroom_expense_save", {
            room: input.classroom_id,
            p_id: input.expense_id ?? null,
            p_data: row
        });
        if (error || data !== "ok")
            throw new ToolError(FAILURES[String(data)] ?? "No pudimos guardar el gasto.");
        return {
            saved: true,
            action: current ? "editado" : "registrado",
            currency,
            concept: row.concept,
            amount: row.amount_cents / 100,
            date: row.spent_on,
            category: row.category,
            status: row.status
        };
    }
});
export const deleteExpense = defineTool({
    name: "delete_expense",
    title: "Borrar un gasto",
    description: "Borra un gasto de Contabilidad y deja de contar en el informe. Irreversible: muestra cuál es (list_expenses) y pide confirmación explícita.",
    level: "comercio",
    readOnly: false,
    destructive: true,
    input: z.object({
        classroom_id: id("Aula"),
        expense_id: id("Gasto"),
        confirm: z.literal(true).describe("Debe ser true: la persona confirmó")
    }),
    async run({ db }, input) {
        const { data, error } = await db.rpc("classroom_expense_delete", { room: input.classroom_id, p_id: input.expense_id });
        if (error || data !== "ok")
            throw new ToolError(FAILURES[String(data)] ?? "No pudimos borrar el gasto.");
        return { deleted: true };
    }
});

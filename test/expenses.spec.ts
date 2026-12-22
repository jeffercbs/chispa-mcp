import { describe, expect, it } from "vitest";
import type { ToolContext } from "../src/mcp/tool.js";
import { deleteExpense, listExpenses, saveExpense } from "../src/tools/expenses.js";

const ROOM = "22222222-2222-4222-8222-222222222222";
const EXPENSE = "33333333-3333-4333-8333-333333333333";

const stored = {
	id: EXPENSE,
	spent_on: "2026-12-05",
	category: "publicidad",
	concept: "Anuncios de diciembre",
	supplier: "Meta",
	document: "F-1",
	payment_method: "tarjeta",
	amount_cents: 5_000_000,
	status: "pagado",
	note: null
};

function setup(answer: unknown = "ok") {
	const calls: { name: string; args: Record<string, unknown> }[] = [];
	const db = {
		rpc: async (name: string, args: Record<string, unknown>) => {
			calls.push({ name, args });
			if (name !== "classroom_accounting") return { data: answer, error: null };
			return {
				data: {
					expenses: [stored, { ...stored, id: "x", spent_on: "2026-11-01", status: "pendiente", amount_cents: 2_000_000 }],
					payouts: [{ paid_on: "2026-12-10", count: 1, amount_cents: 700_000 }],
					team_owed_cents: 300_000
				},
				error: null
			};
		}
	};
	const saved = () => calls.find((call) => call.name === "classroom_expense_save")?.args;
	return { context: { db, currency: "COP" } as unknown as ToolContext, calls, saved };
}

const save = (context: ToolContext, input: Record<string, unknown>) =>
	saveExpense.run(context, saveExpense.input.parse({ classroom_id: ROOM, ...input }));

describe("gastos", () => {
	it("registra en centavos y completa estado y medio de pago", async () => {
		const { context, saved } = setup();
		await save(context, { concept: "Hosting", amount: 80_000, category: "tecnologia", date: "2026-12-20" });
		expect(saved()).toMatchObject({
			room: ROOM,
			p_id: null,
			p_data: { concept: "Hosting", amount_cents: 8_000_000, status: "pagado", payment_method: "transferencia", spent_on: "2026-12-20" }
		});
	});

	it("al registrar exige concepto, valor y categoría", () => {
		expect(saveExpense.input.safeParse({ classroom_id: ROOM, concept: "Hosting" }).success).toBe(false);
		expect(saveExpense.input.safeParse({ classroom_id: ROOM, concept: "Hosting", amount: 10.5, category: "otros" }).success).toBe(false);
	});

	it("al editar conserva lo que no se envía y borra lo que llega vacío", async () => {
		const { context, saved } = setup();
		await save(context, { expense_id: EXPENSE, amount: 60_000, supplier: "" });
		expect(saved()).toMatchObject({
			p_id: EXPENSE,
			p_data: { concept: "Anuncios de diciembre", amount_cents: 6_000_000, supplier: "", document: "F-1", spent_on: "2026-12-05" }
		});
	});

	it("no registra dos veces el mismo gasto salvo que se confirme", async () => {
		const same = { concept: "anuncios de DICIEMBRE", amount: 50_000, category: "publicidad", date: "2026-12-05" };
		const first = setup();
		await expect(save(first.context, same)).rejects.toThrow("Ya hay un gasto");
		expect(first.saved()).toBeUndefined();
		const second = setup();
		await save(second.context, { ...same, allow_duplicate: true });
		expect(second.saved()).toBeDefined();
	});

	it("explica por qué la base rechazó el gasto", async () => {
		const { context } = setup("fecha_futura");
		await expect(save(context, { concept: "Hosting", amount: 1, category: "otros", date: "2030-01-01" })).rejects.toThrow("fecha futura");
	});

	it("lista con totales del periodo", async () => {
		const { context } = setup();
		const result = await listExpenses.run(context, listExpenses.input.parse({ classroom_id: ROOM, from: "2026-12-01" }));
		expect(result).toMatchObject({ total: 1, paid: 50_000, pending: 0, team_paid: 7_000, team_owed_today: 3_000 });
	});

	it("borrar exige confirmación", async () => {
		expect(deleteExpense.input.safeParse({ classroom_id: ROOM, expense_id: EXPENSE }).success).toBe(false);
		const { context, calls } = setup();
		await deleteExpense.run(context, { classroom_id: ROOM, expense_id: EXPENSE, confirm: true });
		expect(calls).toEqual([{ name: "classroom_expense_delete", args: { room: ROOM, p_id: EXPENSE } }]);
	});
});

import { deleteSession, loadSession } from "@/lib/server/memory/sessionStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const valid = (id: string | null): id is string => !!id && /^[A-Za-z0-9_-]{8,64}$/.test(id);

export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  if (!valid(id)) return Response.json({ error: "bad id" }, { status: 400 });
  const s = await loadSession(id);
  const customer = s.customer ? (({ customerId: _c, ...card }) => card)(s.customer) : null;
  return Response.json({ id: s.id, customer, history: s.history, tickets: s.tickets, actions: s.actions, totals: s.totals, pendingAction: s.pendingAction ?? null });
}

export async function DELETE(req: Request) {
  const id = new URL(req.url).searchParams.get("id");
  if (!valid(id)) return Response.json({ error: "bad id" }, { status: 400 });
  await deleteSession(id);
  return Response.json({ ok: true });
}

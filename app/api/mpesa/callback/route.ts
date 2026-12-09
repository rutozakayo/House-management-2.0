import "server-only";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { mpesaPayments } from "@/lib/db/schema";
import { queryStkPush } from "@/lib/mpesa/daraja";
import {
  isCallbackCorrelated,
  isTerminalPaymentStatus,
  parseStkCallback,
  resolveStkCallbackOutcome,
  verifyCallbackState,
} from "@/lib/mpesa/validation.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "no-store, max-age=0" };

type StkCallback = {
  checkoutRequestId: string;
  resultCode: number | null;
  amount: number | null;
  phoneNumber: string | null;
  receipt: string;
};

type CallbackOutcome =
  | { status: "ignore" }
  | { status: "needs_review"; resultCode: number | null; resultDescription: string }
  | { status: "failed"; resultCode: number; resultDescription: string }
  | { status: "succeeded"; resultCode: 0; resultDescription: string; receipt: string };

function acknowledge() {
  return Response.json({ ResultCode: 0, ResultDesc: "Accepted" }, { headers });
}

export async function POST(request: Request) {
  const stateToken = new URL(request.url).searchParams.get("state") ?? "";
  const secret = process.env.BETTER_AUTH_SECRET;
  const state = secret ? verifyCallbackState(stateToken, secret) : null;
  if (!state) {
    return Response.json({ ResultCode: 1, ResultDesc: "Invalid callback." }, { status: 400, headers });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ ResultCode: 1, ResultDesc: "Invalid callback." }, { status: 400, headers });
  }

  const callback = parseStkCallback(payload) as StkCallback | null;
  if (!callback) return acknowledge();

  const [payment] = await db
    .select({
      id: mpesaPayments.id,
      userId: mpesaPayments.userId,
      checkoutRequestId: mpesaPayments.checkoutRequestId,
      amount: mpesaPayments.amount,
      phoneNumber: mpesaPayments.phoneNumber,
      status: mpesaPayments.status,
    })
    .from(mpesaPayments)
    .where(
      and(
        eq(mpesaPayments.id, state.paymentId),
        eq(mpesaPayments.userId, state.userId),
      ),
    )
    .limit(1);

  if (!payment || !isCallbackCorrelated(payment, callback.checkoutRequestId)) return acknowledge();
  if (isTerminalPaymentStatus(payment.status)) return acknowledge();

  const callbackReceivedAt = new Date();
  let queryResult: { responseCode: string; resultCode: string } | null = null;
  if (callback.resultCode !== null) {
    try {
      queryResult = await queryStkPush(callback.checkoutRequestId);
    } catch {
      queryResult = null;
    }
  }

  const outcome = resolveStkCallbackOutcome(payment, callback, queryResult) as CallbackOutcome;
  if (outcome.status === "ignore") return acknowledge();

  const updateFields: Partial<typeof mpesaPayments.$inferInsert> = {
    callbackReceivedAt,
    updatedAt: callbackReceivedAt,
    status: outcome.status,
    resultCode: outcome.resultCode,
    resultDescription: outcome.resultDescription,
  };
  if (outcome.status === "succeeded" || outcome.status === "failed") {
    updateFields.checkoutRequestId = callback.checkoutRequestId;
  }
  if (outcome.status === "succeeded") {
    updateFields.mpesaReceiptNumber = outcome.receipt;
    updateFields.completedAt = callbackReceivedAt;
  }

  const checkoutRequestCondition = payment.checkoutRequestId
    ? eq(mpesaPayments.checkoutRequestId, payment.checkoutRequestId)
    : or(
        isNull(mpesaPayments.checkoutRequestId),
        eq(mpesaPayments.checkoutRequestId, callback.checkoutRequestId),
      );

  await db
    .update(mpesaPayments)
    .set(updateFields)
    .where(
      and(
        eq(mpesaPayments.id, payment.id),
        eq(mpesaPayments.userId, payment.userId),
        inArray(mpesaPayments.status, ["pending", "needs_review"]),
        checkoutRequestCondition,
      ),
    );

  return acknowledge();
}

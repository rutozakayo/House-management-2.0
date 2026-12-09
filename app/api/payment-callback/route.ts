import { POST as handleMpesaCallback } from "@/app/api/mpesa/callback/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return handleMpesaCallback(request);
}

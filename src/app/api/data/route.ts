import { resetDb, shopSnapshot } from "@/lib/db";
import { isAuthorized, unauthorized } from "@/lib/guard";

export const dynamic = "force-dynamic";

// Хажуугийн самбарт DB-ийн одоогийн төлөвийг харуулна.
export async function GET(req: Request) {
  if (!isAuthorized(req)) return unauthorized();
  return Response.json(await shopSnapshot());
}

// DB-г анхны жишээ өгөгдөл рүү буцаагаад шинэ төлөвийг буцаана.
export async function POST(req: Request) {
  if (!isAuthorized(req)) return unauthorized();
  await resetDb();
  return Response.json(await shopSnapshot());
}

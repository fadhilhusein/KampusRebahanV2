import { NextResponse } from "next/server";
import { isMaintenanceMode } from "@/lib/settings";
import { MAINTENANCE_MESSAGE } from "@/lib/maintenance-text";

/** Returns a 503 response while maintenance mode is on; call at the top of every purchase/payment route. */
export async function maintenanceBlock() {
  return (await isMaintenanceMode())
    ? NextResponse.json({ success: false, message: MAINTENANCE_MESSAGE }, { status: 503 })
    : null;
}

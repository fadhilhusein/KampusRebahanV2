"use client";

import { createContext, useContext, useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { PopupDialog } from "@/components/landing/InfoPopup";
import { MAINTENANCE_MESSAGE } from "@/lib/maintenance-text";

const MaintenanceContext = createContext(false);

/** True while an admin has maintenance mode on. Buy/pay buttons use it to disable themselves. */
export const useMaintenance = () => useContext(MaintenanceContext);

const popup = {
  type: "warning" as const,
  title: "Website sedang maintenance",
  body: `${MAINTENANCE_MESSAGE}\nKamu masih bisa melihat produk dan riwayat transaksi. Silakan kembali beberapa saat lagi.`,
  image: "",
  ctaLabel: "",
  ctaHref: "",
  frequency: "once" as const,
  version: "maintenance",
};

// shortcut: read once on page load, a visitor already on the site sees the change after a reload; the API blocks purchases either way.
export default function MaintenanceProvider({ children }: { children: React.ReactNode }) {
  const [maintenance, setMaintenance] = useState(false);
  const [open, setOpen] = useState(false);
  const inAdmin = usePathname().startsWith("/dashboard/admin");

  useEffect(() => {
    fetch("/api/settings/public")
      .then((r) => r.json())
      .then((d) => {
        if (d.success && d.data.maintenanceMode) {
          setMaintenance(true);
          setOpen(true);
        }
      })
      .catch(() => {});
  }, []);

  return (
    <MaintenanceContext.Provider value={maintenance}>
      {children}
      {maintenance && !inAdmin && <PopupDialog popup={popup} open={open} onClosed={() => setOpen(false)} />}
    </MaintenanceContext.Provider>
  );
}

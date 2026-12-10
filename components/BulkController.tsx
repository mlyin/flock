"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import BulkBar from "./BulkBar";

/**
 * Selection for a server-rendered table.
 *
 * The inventory table renders on the server — photos, signed URLs, fee maths —
 * and turning it into a client component to get checkboxes would drag all of
 * that across the boundary for the sake of a Set of ids.
 *
 * So the checkboxes are plain server-rendered inputs carrying data-bulk-id (and
 * a header input carrying data-bulk-all), and this listens for changes on the
 * container. Event delegation keeps the table a server component while giving
 * sellers full Select-All + indeterminate state + contextual bulk actions.
 */
export default function BulkController({
  children,
  hasNode = false,
}: {
  children: React.ReactNode;
  hasNode?: boolean;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<string[]>([]);

  const sync = useCallback((event?: Event) => {
    const root = container.current;
    if (!root) return;
    const target = event?.target as HTMLInputElement | null;
    const boxes = [...root.querySelectorAll<HTMLInputElement>("input[data-bulk-id]")];
    const master = root.querySelector<HTMLInputElement>("input[data-bulk-all]");

    if (target && target.hasAttribute("data-bulk-all")) {
      for (const box of boxes) box.checked = target.checked;
    }

    const picked = boxes.filter((b) => b.checked).map((b) => b.dataset.bulkId!).filter(Boolean);
    if (master) {
      master.checked = boxes.length > 0 && picked.length === boxes.length;
      master.indeterminate = picked.length > 0 && picked.length < boxes.length;
    }
    setSelected(picked);
  }, []);

  useEffect(() => {
    const root = container.current;
    if (!root) return;
    root.addEventListener("change", sync);
    return () => root.removeEventListener("change", sync);
  }, [sync]);

  const clear = useCallback(() => {
    const root = container.current;
    if (root) {
      for (const box of root.querySelectorAll<HTMLInputElement>("input[data-bulk-id]")) {
        box.checked = false;
      }
      const master = root.querySelector<HTMLInputElement>("input[data-bulk-all]");
      if (master) {
        master.checked = false;
        master.indeterminate = false;
      }
    }
    setSelected([]);
  }, []);

  return (
    <div ref={container}>
      {children}
      <BulkBar selected={selected} onClear={clear} hasNode={hasNode} />
    </div>
  );
}

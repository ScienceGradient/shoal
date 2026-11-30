import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * A fold the person opens and closes. `open` only ever unfolds it (a page came for what is inside, a folder is set,
 * routing runs); it never folds it shut while it is in use, as a `<details open>` that follows a prop would.
 */
export function Fold({
  summary,
  open = false,
  className,
  children,
}: {
  summary: ReactNode;
  open?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [shown, setShown] = useState(open);
  useEffect(() => {
    if (open) setShown(true);
  }, [open]);
  return (
    <details
      className={cn("group/fold", className)}
      open={shown}
      onToggle={(e) => setShown(e.currentTarget.open)}
    >
      <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 text-body text-fg-2 transition-colors hover:text-fg-1 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-4 w-4 shrink-0 text-fg-3 transition-transform duration-[var(--shoal-fast)] group-open/fold:rotate-90" />
        {summary}
      </summary>
      {children}
    </details>
  );
}

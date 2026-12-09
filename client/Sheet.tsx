import { useEffect, useRef, type ReactNode } from "react";

/**
 * A modal bottom sheet. It is open while mounted: the parent closes it by unmounting it,
 * and hears about Escape through onClose.
 */
export function Sheet({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    // "close" fires asynchronously, after a reopen in dev (StrictMode mounts twice): only
    // a dialog that is still closed was really dismissed.
    <dialog ref={ref} onClose={() => ref.current?.open || onClose()}>
      {children}
    </dialog>
  );
}

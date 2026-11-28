import { X } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';

export function Drawer({ title, close, children, wide, modal, busy, returnFocusTo }: {
  title: string;
  close(): void;
  children: ReactNode;
  wide?: boolean;
  modal?: boolean;
  busy?: boolean;
  returnFocusTo?: HTMLElement | null | (() => HTMLElement | null);
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const returnFocus = useRef(returnFocusTo);
  returnFocus.current = returnFocusTo;
  const closeRef = useRef(close);
  closeRef.current = close;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const cancelledRef = useRef(false);

  useEffect(() => {
    const node = dialog.current;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (node && !node.open) node.showModal();
    return () => {
      const explicit = typeof returnFocus.current === 'function' ? returnFocus.current() : returnFocus.current;
      const target = explicit && explicit.isConnected && !explicit.hasAttribute('disabled')
        ? explicit
        : opener.current && opener.current.isConnected && !opener.current.hasAttribute('disabled')
          ? opener.current
          : null;
      if (target && (!document.activeElement || document.activeElement === document.body || !document.activeElement.isConnected)) {
        target.focus();
      }
    };
  }, []);

  return <dialog ref={dialog} className={modal ? 'modal' : wide ? 'drawer wide' : 'drawer'} aria-label={title}
    onCancel={event => {
      event.preventDefault();
      if (busyRef.current) return;
      cancelledRef.current = true;
      closeRef.current();
      cancelledRef.current = false;
    }}
    onClose={() => {
      const node = dialog.current;
      if (!node || cancelledRef.current) return;
      if (busyRef.current) {
        if (!node.open) node.showModal();
        return;
      }
      closeRef.current();
      queueMicrotask(() => {
        if (node.isConnected && !node.open) node.showModal();
      });
    }}>
    <header><h2>{title}</h2><button type="button" className="icon" aria-label="Закрыть" onClick={close} disabled={busy}><X /></button></header>
    {children}
  </dialog>;
}

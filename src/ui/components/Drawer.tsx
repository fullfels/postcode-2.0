import { X } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';

export function Drawer({ title, close, children, wide, modal, busy }: { title: string; close(): void; children: ReactNode; wide?: boolean; modal?: boolean; busy?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className={modal ? 'modal' : wide ? 'drawer wide' : 'drawer'} aria-label={title}
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <header><h2>{title}</h2><button className="icon" aria-label="Закрыть" onClick={close} disabled={busy}><X /></button></header>
    {children}
  </dialog>;
}

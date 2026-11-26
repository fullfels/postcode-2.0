import { Archive, Box, Files, ScanBarcode, Truck } from 'lucide-react';
import type { ReactNode } from 'react';

const sections = [
  ['Обработка', ScanBarcode, '#processing'], ['Ёмкости', Box, '#containers'], ['Документы', Files, '#documents'], ['Вывоз', Truck, '#dispatch'], ['Архив', Archive, '#archive'],
] as const;

export function AppShell({ children, section, office }: { children: ReactNode; office?: string | undefined; section: 'processing' | 'containers' | 'documents' | 'dispatch' | 'archive' }) {
  const active = sections.findIndex(([, , href]) => href === '#' + section);
  return <div className="shell">
    <aside className="sidebar">
      <div className="brand"><span>Почта России</span><Box aria-label="Почта России" /></div>
      <nav aria-label="Рабочее место">{sections.map(([name, Icon, href], index) =>
        <a href={href} aria-current={index === active ? 'page' : undefined} key={name}><Icon /><span>{name}</span></a>
      )}</nav>
      <div className="operator"><strong>Оператор</strong>{office && <small>ОПС {office}</small>}</div>
    </aside>
    <div className="workspace">
      <header className="header">{(sections[active] ?? sections[0])[0]}<span> · Оператор{office && ' · ОПС ' + office}</span></header>
      <main id={section}>{children}</main>
    </div>
  </div>;
}

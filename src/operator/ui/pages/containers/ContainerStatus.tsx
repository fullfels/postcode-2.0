import type { Container } from '../../../contracts/PostalService';

export const statusLabels = { open: 'Открыта', closed: 'Закрыта', transferred: 'Передана' };

export function ContainerStatus({ status }: { status: Container['status'] }) {
  return <span className={'status container-status ' + status}>{statusLabels[status]}</span>;
}

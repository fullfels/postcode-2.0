import { useEffect, useState } from 'react';
import type { PostalViewService } from '../../contracts/PostalService';

export function useWorkspaceFocus(service: PostalViewService) {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!service.refreshWorkspace) return;
    const refresh = () => setRevision(value => value + 1);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [service]);
  return revision;
}

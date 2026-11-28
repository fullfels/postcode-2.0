import { useEffect, useState } from 'react';
import type { PostalViewService } from '../../contracts/PostalService';

export const WORKSPACE_SYNC_CHANNEL = 'outgoing-post-office-sync';

export function useWorkspaceFocus(service: PostalViewService) {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!service.refreshWorkspace) return;
    const refresh = () => setRevision(value => value + 1);
    const onVisibility = () => {
      if (!document.hidden) refresh();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisibility);
    let channel: BroadcastChannel | undefined;
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(WORKSPACE_SYNC_CHANNEL);
      channel.onmessage = refresh;
    }
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
      channel?.close();
    };
  }, [service]);
  return revision;
}

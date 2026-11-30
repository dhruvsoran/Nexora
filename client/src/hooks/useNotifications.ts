import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSocket } from '../store/socket';
import { getNotifications } from '../api/notifications';
import { useEffect } from 'react';

export function useNotifications() {
  const queryClient = useQueryClient();
  const socket = useSocket();
  const query = useQuery({
    queryKey: ['notifications'],
    queryFn: getNotifications,
  });

  useEffect(() => {
    if (!socket) return;
    const handler = () => {
      queryClient.invalidateQueries({ queryKey: ['notifications'] });
    };
    socket.on('notification:new', handler);
    return () => {
      socket.off('notification:new', handler);
    };
  }, [queryClient, socket]);

  return query;
}
import { Navigate, Outlet } from 'react-router-dom';
import { useAuthStore } from '../store/auth';
import { connectSocket } from '../store/socket';
import { useEffect, useState } from 'react';
import { fetchMe } from '../api/auth';
import { Spinner } from './ui/Spinner';

export function ProtectedRoute() {
  const { accessToken, user, setUser } = useAuthStore();
  const [checking, setChecking] = useState(Boolean(accessToken) && !user);

  // Connect whenever we have a session. Previously this only ran when the user had to be
  // re-fetched; since the user is persisted in localStorage, a page reload never connected the
  // socket and all real-time updates silently stopped.
  useEffect(() => {
    if (accessToken) connectSocket();
  }, [accessToken]);

  useEffect(() => {
    if (accessToken && !user) {
      fetchMe()
        .then((u) => {
          setUser(u);
        })
        .catch(() => useAuthStore.getState().logout())
        .finally(() => setChecking(false));
    }
  }, [accessToken, user, setUser]);

  if (!accessToken) return <Navigate to="/login" replace />;
  if (checking) return <Spinner label="Checking session..." />;
  return <Outlet />;
}
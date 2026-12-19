import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { authApi } from "../services/api/endpoints";
import { setUnauthorizedHandler } from "../services/api/client";
import type { User } from "../types/api";
import { isJwtExpired, parseJwtClaims } from "../utils/format";

const SESSION_TOKEN_KEY = "yv_dev_session_token";
const SELECTED_PROJECT_KEY = "yv_selected_project_id";

interface AuthContextValue {
  token: string | null;
  user: User | null;
  isAuthenticated: boolean;
  isInitializing: boolean;
  selectedProjectId: string;
  setSelectedProjectId: (projectId: string) => void;
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, name: string, password: string) => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [token, setToken] = useState<string | null>(() => {
    try {
      const saved = sessionStorage.getItem(SESSION_TOKEN_KEY);
      if (saved && !isJwtExpired(saved)) {
        return saved;
      }
      sessionStorage.removeItem(SESSION_TOKEN_KEY);
      return null;
    } catch {
      return null;
    }
  });
  const [user, setUser] = useState<User | null>(null);
  const [isInitializing, setIsInitializing] = useState<boolean>(() => Boolean(token));
  const [selectedProjectId, setSelectedProjectIdState] = useState<string>(() => {
    try {
      return sessionStorage.getItem(SELECTED_PROJECT_KEY) ?? "";
    } catch {
      return "";
    }
  });

  const setSelectedProjectId = useCallback((projectId: string) => {
    setSelectedProjectIdState(projectId);
    try {
      if (projectId) {
        sessionStorage.setItem(SELECTED_PROJECT_KEY, projectId);
      } else {
        sessionStorage.removeItem(SELECTED_PROJECT_KEY);
      }
    } catch {
      // ignore storage quota errors
    }
  }, []);

  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
    setSelectedProjectIdState("");
    try {
      sessionStorage.removeItem(SESSION_TOKEN_KEY);
      sessionStorage.removeItem(SELECTED_PROJECT_KEY);
    } catch {
      // ignore
    }
    queryClient.clear();
  }, [queryClient]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      logout();
    });
    return () => setUnauthorizedHandler(null);
  }, [logout]);

  // Restore user profile on initial mount when session token exists
  useEffect(() => {
    let active = true;
    if (!token) {
      setIsInitializing(false);
      return;
    }
    if (isJwtExpired(token)) {
      logout();
      setIsInitializing(false);
      return;
    }
    setIsInitializing(true);
    void authApi
      .me(token)
      .then((profile) => {
        if (active) {
          setUser(profile);
        }
      })
      .catch(() => {
        if (active) {
          logout();
        }
      })
      .finally(() => {
        if (active) {
          setIsInitializing(false);
        }
      });

    return () => {
      active = false;
    };
  }, [token, logout]);

  // Enforce automatic client logout when JWT expires
  useEffect(() => {
    if (!token) return;
    const claims = parseJwtClaims(token);
    if (!claims?.exp) return;
    const msRemaining = claims.exp * 1000 - Date.now();
    if (msRemaining <= 0) {
      logout();
      return;
    }
    const timer = window.setTimeout(() => {
      logout();
    }, Math.min(msRemaining, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [token, logout]);

  const persistAuth = useCallback((accessToken: string, userProfile: User) => {
    try {
      sessionStorage.setItem(SESSION_TOKEN_KEY, accessToken);
    } catch {
      // ignore storage errors; keep in memory
    }
    setToken(accessToken);
    setUser(userProfile);
  }, []);

  const login = useCallback(
    async (email: string, password: string) => {
      const res = await authApi.login({ email: email.trim(), password });
      persistAuth(res.access_token, res.user);
    },
    [persistAuth]
  );

  const register = useCallback(
    async (email: string, name: string, password: string) => {
      const res = await authApi.register({
        email: email.trim(),
        name: name.trim(),
        password
      });
      persistAuth(res.access_token, res.user);
    },
    [persistAuth]
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      token,
      user,
      isAuthenticated: Boolean(token && user),
      isInitializing,
      selectedProjectId,
      setSelectedProjectId,
      login,
      register,
      logout
    }),
    [token, user, isInitializing, selectedProjectId, setSelectedProjectId, login, register, logout]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside AuthProvider");
  }
  return ctx;
}

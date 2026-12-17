import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/useAuth";
import { invokeProcore } from "@/hooks/useProcoreConnection";
import {
  PROCORE_PENDING_TENANT_KEY,
  procoreCallbackParams,
  procoreStateTenant,
} from "@/lib/procoreConnection";

/**
 * /integrations/procore/callback: where Procore sends the person after they approve (or refuse)
 * ChecksOps. Hands Procore's one-time code to the server, then returns to the company's Settings →
 * Partners tab. The code is used once: a reload after success shows an error, not a second connect.
 */
export default function ProcoreCallback() {
  const { user, loading } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [message, setMessage] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (loading || !user || started.current) return;
    started.current = true;
    const params = procoreCallbackParams(location.search);
    if (params.kind === "denied") {
      setMessage("Procore was not connected because the sign-in was cancelled.");
      return;
    }
    if (params.kind === "invalid") {
      setMessage("This page needs a Procore sign-in. Start again from Settings → Partners.");
      return;
    }
    let tenantId: string | null = null;
    try {
      tenantId = sessionStorage.getItem(PROCORE_PENDING_TENANT_KEY);
      sessionStorage.removeItem(PROCORE_PENDING_TENANT_KEY);
    } catch {
      tenantId = null;
    }
    tenantId = tenantId || procoreStateTenant(params.state);
    if (!tenantId) {
      setMessage("We could not tell which company this is for. Start again from Settings → Partners.");
      return;
    }
    // Drop the code from the address bar so it is not kept in history.
    window.history.replaceState(null, "", location.pathname);
    invokeProcore(tenantId, { action: "complete", code: params.code, state: params.state }, "We could not connect Procore. Start again from Settings.")
      .then((reply) => {
        const slug = typeof reply.tenant_slug === "string" ? reply.tenant_slug : null;
        navigate(slug ? `/${slug}/settings?tab=partners&procore=connected` : "/login", { replace: true });
      })
      .catch((error: unknown) => {
        setMessage(error instanceof Error ? error.message : "We could not connect Procore. Start again from Settings.");
      });
  }, [loading, user, location.pathname, location.search, navigate]);

  // The sign-in started from a signed-in page on this site, so a missing session means it ended in between.
  const signedOut = !loading && !user;
  const shown = signedOut ? "Sign in to ChecksOps, then connect Procore again from Settings → Partners." : message;

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-6">
      <div className="max-w-md space-y-4 text-center">
        {shown ? (
          <>
            <h1 className="text-lg font-semibold">Procore is not connected</h1>
            <p className="text-sm text-muted-foreground">{shown}</p>
            <Button asChild variant="outline"><Link to="/login">Back to ChecksOps</Link></Button>
          </>
        ) : (
          <>
            <Loader2 className="mx-auto h-6 w-6 animate-spin text-muted-foreground" />
            <p className="text-sm text-muted-foreground">Connecting Procore…</p>
          </>
        )}
      </div>
    </div>
  );
}

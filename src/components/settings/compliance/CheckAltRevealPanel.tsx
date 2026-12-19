import { useEffect, useRef, useState } from "react";
import { Copy, Eye, EyeOff, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { useStepUp } from "@/hooks/useStepUp";
import { supabase } from "@/integrations/supabase/client";
import { maskedEin, safeErrorMessage } from "@/lib/payments/moovOnboarding";
import {
  CHECKALT_REVEAL_FUNCTION,
  CHECKALT_REVEAL_MS,
  revealCheckAltDetails,
  type CheckAltReveal,
} from "@/lib/payments/checkAltReveal";

/**
 * Platform Admin -> Tenant -> Compliance & Docs: "Show for Check Alt form".
 *
 * Shows the tenant's legal name, EIN and full bank account and routing numbers so the platform
 * owner can fill in the form sent to CheckAlt. Each reveal needs a fresh authenticator code and is
 * audited by the server. The numbers are held in this component's state only (never in the query
 * cache or storage), hidden after CHECKALT_REVEAL_MS and cleared when the panel unmounts.
 */
export function CheckAltRevealPanel({ tenantId }: { tenantId: string }) {
  const { toast } = useToast();
  const { requireStepUp } = useStepUp();
  const [details, setDetails] = useState<CheckAltReveal | null>(null);
  const [loading, setLoading] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hide = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setDetails(null);
  };

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  // Another tenant: never keep the previous tenant's numbers on screen.
  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setDetails(null);
  }, [tenantId]);

  async function handleShow() {
    setLoading(true);
    try {
      const result = await revealCheckAltDetails({
        tenantId,
        send: (body) => supabase.functions.invoke(CHECKALT_REVEAL_FUNCTION, { body }),
        requireStepUp,
      });
      setDetails(result);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setDetails(null), CHECKALT_REVEAL_MS);
    } catch (e) {
      toast({ title: "We couldn't show the deposit service details. Try again.", description: safeErrorMessage(e), variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }

  const copy = (label: string, value: string | null) => {
    if (!value) return;
    void navigator.clipboard?.writeText(value).then(
      () => toast({ title: `${label} copied` }),
      () => toast({ title: `We couldn't copy the ${label.toLowerCase()}. Select it and copy it yourself.`, variant: "destructive" }),
    );
  };

  return (
    <div className="space-y-3" data-testid="checkalt-reveal">
      <p className="text-[11px] text-muted-foreground">
        The EIN and full bank account and routing numbers for the form sent to Check Alt. Each view needs a
        code from your authenticator app and is recorded. They hide again after {Math.round(CHECKALT_REVEAL_MS / 60_000)} minutes.
      </p>

      {details ? (
        <Button type="button" size="sm" variant="outline" className="h-8 text-xs" onClick={hide}>
          <EyeOff className="h-3.5 w-3.5 mr-1.5" /> Hide
        </Button>
      ) : (
        <Button type="button" size="sm" className="h-8 text-xs" onClick={handleShow} disabled={loading}>
          {loading ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Eye className="h-3.5 w-3.5 mr-1.5" />}
          Show for Check Alt form
        </Button>
      )}

      {details && (
        <div className="space-y-3 rounded-md border border-border p-3" aria-live="polite">
          <dl className="grid sm:grid-cols-2 gap-x-4 gap-y-2 text-xs">
            <Row label="Legal business name" value={details.legal_name} />
            <Row
              label="EIN"
              value={details.ein}
              missing={details.ein_masked ? maskedEin(details.ein_masked) : "Not on file"}
              onCopy={() => copy("EIN", details.ein)}
            />
          </dl>

          {details.banks.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">No bank account on file for this organization.</p>
          ) : (
            details.banks.map((bank) => (
              <div key={bank.payment_method_id} className="space-y-2 border-t border-border pt-3">
                <p className="text-xs font-medium">
                  {bank.bank_name ?? "Bank account"}
                  {bank.is_default && <span className="ml-1.5 text-[10px] text-muted-foreground">(default)</span>}
                  {bank.verification_status && (
                    <span className="ml-1.5 text-[10px] text-muted-foreground">· {bank.verification_status}</span>
                  )}
                </p>
                <dl className="grid sm:grid-cols-2 gap-x-4 gap-y-2 text-xs">
                  <Row label="Account holder" value={bank.holder_name} />
                  <Row label="Account type" value={bank.account_type} />
                  <Row
                    label="Routing number"
                    value={bank.routing_number}
                    missing={bank.routing_last_four ? `••••${bank.routing_last_four} (full number not on file)` : "Not on file"}
                    onCopy={() => copy("Routing number", bank.routing_number)}
                  />
                  <Row
                    label="Account number"
                    value={bank.account_number}
                    missing={bank.last_four ? `••••${bank.last_four} (full number not on file)` : "Not on file"}
                    onCopy={() => copy("Account number", bank.account_number)}
                  />
                </dl>
                {(!bank.account_number || !bank.routing_number) && (
                  <p className="text-[11px] text-amber-600">
                    This bank was added before full numbers were stored. Ask the organization to add it again to see the full numbers here.
                  </p>
                )}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function Row({
  label,
  value,
  missing = "Not on file",
  onCopy,
}: {
  label: string;
  value: string | null;
  missing?: string;
  onCopy?: () => void;
}) {
  return (
    <div className="space-y-0.5">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className="flex items-center gap-1.5">
        <span className={value ? "font-mono" : "text-muted-foreground"}>{value ?? missing}</span>
        {value && onCopy && (
          <Button type="button" size="sm" variant="ghost" className="h-6 px-1.5" onClick={onCopy} aria-label={`Copy ${label.toLowerCase()}`}>
            <Copy className="h-3 w-3" />
          </Button>
        )}
      </dd>
    </div>
  );
}

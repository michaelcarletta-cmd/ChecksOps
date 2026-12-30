import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, Copy, Link2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { SectionCard } from "@/components/settings/SectionCard";
import { useToast } from "@/hooks/use-toast";

/** The company's own Partner Code: another company adds it as a vendor with this code and pays its wallet. */
export function VendorPartnerCodeCard({ tenantId }: { tenantId: string }) {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);
  const { data: code, isLoading, error } = useQuery({
    queryKey: ["vendor-ops-partner-code", tenantId],
    queryFn: async () => {
      const { data, error } = await supabase.from("tenants").select("partner_code").eq("id", tenantId).maybeSingle();
      if (error) throw error;
      return data?.partner_code ?? null;
    },
  });

  const copy = async () => {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast({ title: "We couldn't copy the code", description: "Select the code and copy it yourself.", variant: "destructive" });
    }
  };

  return (
    <SectionCard
      title="Your Partner Code"
      icon={<Link2 className="h-4 w-4 text-primary" />}
      description="Give this code to a company that wants to pay you."
    >
      {code ? (
        <div className="flex items-center gap-3">
          <code className="min-w-0 break-all rounded-md border border-border/60 bg-muted/30 px-4 py-2 font-mono text-lg font-bold tracking-widest">
            {code}
          </code>
          <Button variant="outline" size="icon" onClick={() => void copy()} aria-label="Copy partner code">
            {copied ? <Check className="h-4 w-4 text-success" /> : <Copy className="h-4 w-4" />}
          </Button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {isLoading ? "Loading..." : error ? "We couldn't load your code. Refresh the page to try again." : "Your company has no Partner Code yet. Contact ChecksOps to get one."}
        </p>
      )}
      <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
        <li>They add it in Settings → Bank Account/Payees → Vendors.</li>
        <li>Their payments go straight to your ChecksOps Wallet.</li>
        <li>If your code doesn't work for them, ask ChecksOps to turn on vendor payments for your company.</li>
      </ul>
    </SectionCard>
  );
}

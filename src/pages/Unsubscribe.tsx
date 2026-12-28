import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { awsApiBaseUrl } from "@/lib/awsStaging";
import { checkUnsubscribeLink, confirmUnsubscribe, type UnsubscribeResult } from "@/lib/emailUnsubscribe";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Loader2, MailCheck, MailX } from "lucide-react";

type State = UnsubscribeResult | { kind: "loading" } | { kind: "confirming" };

export default function Unsubscribe() {
  const [params] = useSearchParams();
  const token = params.get("token") ?? "";
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    let current = true;
    setState({ kind: "loading" });
    checkUnsubscribeLink(awsApiBaseUrl(), token).then((result) => {
      if (current) setState(result);
    });
    return () => {
      current = false;
    };
  }, [token]);

  const confirm = async () => {
    setState({ kind: "confirming" });
    setState(await confirmUnsubscribe(awsApiBaseUrl(), token));
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {state.kind === "done" || state.kind === "already" ? (
              <MailX className="h-5 w-5 text-primary" />
            ) : (
              <MailCheck className="h-5 w-5 text-primary" />
            )}
            Email preferences
          </CardTitle>
          <CardDescription>Manage your ChecksOps email subscription.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {state.kind === "loading" && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Validating link…
            </div>
          )}
          {state.kind === "valid" && (
            <>
              <p className="text-sm">Click below to unsubscribe from ChecksOps emails.</p>
              <Button onClick={confirm} className="w-full">Confirm unsubscribe</Button>
            </>
          )}
          {state.kind === "confirming" && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Unsubscribing…
            </div>
          )}
          {state.kind === "done" && (
            <p className="text-sm">You're unsubscribed. You won't receive further emails.</p>
          )}
          {state.kind === "already" && (
            <p className="text-sm">This address is already unsubscribed.</p>
          )}
          {(state.kind === "invalid" || state.kind === "error") && (
            <p className="text-sm text-destructive">{state.message}</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useToast } from "@/hooks/use-toast";
import { Percent } from "lucide-react";
import {
  formatFee,
  parseFeeInput,
  useSaveStakeholderFee,
  type StakeholderFee,
  type StakeholderFeeType,
} from "@/lib/payments/stakeholderFees";

/**
 * The fee a stakeholder receives from this check: a percent of the check or a flat amount. It pre-fills
 * their payout at disbursement (still editable there). Nothing is paid from here.
 */
export function StakeholderFeeEditor({
  checkId,
  checkStakeholderId,
  name,
  fee,
}: {
  checkId: string;
  checkStakeholderId: string;
  name: string;
  fee: StakeholderFee | null;
}) {
  const { toast } = useToast();
  const save = useSaveStakeholderFee(checkId);
  const [open, setOpen] = useState(false);
  const [type, setType] = useState<StakeholderFeeType>(fee?.type ?? "percent");
  const [value, setValue] = useState(fee ? String(fee.value) : "");
  const [saving, setSaving] = useState(false);

  const reset = () => {
    setType(fee?.type ?? "percent");
    setValue(fee ? String(fee.value) : "");
  };

  const submit = async (next: StakeholderFee | null) => {
    setSaving(true);
    try {
      await save(checkStakeholderId, next);
      toast({ title: next ? `Fee saved: ${formatFee(next)}` : "Fee removed" });
      setOpen(false);
    } catch (e: unknown) {
      toast({ title: "We couldn't save the fee. Try again.", description: e instanceof Error ? e.message : String(e), variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const onSave = () => {
    const parsed = parseFeeInput(type, value);
    if (parsed.error) {
      toast({ title: "That fee won't work", description: parsed.error, variant: "destructive" });
      return;
    }
    void submit(parsed.fee);
  };

  return (
    <Popover open={open} onOpenChange={(o) => { setOpen(o); if (o) reset(); }}>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant={fee ? "secondary" : "outline"}
          className="h-8 rounded-full px-3 text-xs"
          title={`The fee ${name} receives from this check; it pre-fills their payment`}
        >
          <Percent className="h-3 w-3 mr-1" />
          {fee ? formatFee(fee) : "Set fee"}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-64 space-y-2 p-3" align="end">
        <p className="text-xs font-medium">Fee for {name}</p>
        <div className="flex gap-1" role="radiogroup" aria-label="Fee type">
          {(["percent", "flat"] as const).map((t) => (
            <Button
              key={t}
              type="button"
              size="sm"
              variant={type === t ? "default" : "outline"}
              className="h-7 flex-1 text-xs"
              role="radio"
              aria-checked={type === t}
              onClick={() => setType(t)}
            >
              {t === "percent" ? "% of check" : "Flat $"}
            </Button>
          ))}
        </div>
        <Input
          inputMode="decimal"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={type === "percent" ? "e.g. 10" : "e.g. 500.00"}
          className="h-8 text-sm"
          aria-label={type === "percent" ? "Fee percent" : "Fee amount in dollars"}
        />
        <p className="text-[10px] text-muted-foreground">Pre-fills their payment when you pay them; you can still change it there.</p>
        <div className="flex gap-1">
          <Button size="sm" className="h-7 flex-1 text-xs" disabled={saving} onClick={onSave}>Save</Button>
          {fee && (
            <Button size="sm" variant="outline" className="h-7 text-xs" disabled={saving} onClick={() => void submit(null)}>
              Remove
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

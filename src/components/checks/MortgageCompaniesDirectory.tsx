import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { toast } from "sonner";
import { displayCase } from "@/lib/displayCase";
import { mortgageCompanyNameCounts, mortgageCompanyNameKey } from "@/lib/mortgageCompanyName";
import {
  Building2, Mail, Phone, User, Plus, Search, Pencil, Globe, MapPin, Trash2,
} from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  MortgageCompanyEditorDialog,
  type MortgageCompanyRecord,
} from "./MortgageCompanyEditorDialog";

interface Props {
  searchQuery?: string;
}

export function MortgageCompaniesDirectory({ searchQuery: externalSearch }: Props) {
  const [companies, setCompanies] = useState<MortgageCompanyRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [localSearch, setLocalSearch] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<MortgageCompanyRecord | null>(null);
  const [prefillName, setPrefillName] = useState<string | undefined>(undefined);
  const [detected, setDetected] = useState<string[]>([]);
  const [removeTarget, setRemoveTarget] = useState<MortgageCompanyRecord | null>(null);

  const search = (externalSearch ?? "") || localSearch;

  useEffect(() => {
    void fetchCompanies();
    void fetchDetected();
  }, []);

  const fetchDetected = async () => {
    const { data } = await supabase
      .from("check_endorsements")
      .select("payee_name")
      .eq("payee_type", "mortgage_company")
      .not("payee_name", "is", null)
      .limit(1000);
    const names = Array.from(
      new Set(((data ?? []) as any[]).map((r) => String(r.payee_name).trim()).filter(Boolean)),
    ).sort((a, b) => a.localeCompare(b));
    setDetected(names);
  };


  const fetchCompanies = async () => {
    setLoading(true);
    const { data, error } = await supabase
      .from("mortgage_companies")
      .select(
        "id, name, contact_name, phone, phone_extension, email, mortgage_site, address_line_1, address_line_2, address_line_3, address_line_4, address_line_5, is_active"
      )
      .eq("is_active", true)
      .order("name");

    if (error) {
      toast.error("We couldn't load the mortgage companies. Refresh the page to try again.");
    } else {
      setCompanies((data || []) as MortgageCompanyRecord[]);
    }
    setLoading(false);
  };

  const filtered = useMemo(() => {
    if (!search.trim()) return companies;
    const q = search.toLowerCase();
    return companies.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.contact_name?.toLowerCase().includes(q) ||
        c.email?.toLowerCase().includes(q) ||
        c.phone?.toLowerCase().includes(q)
    );
  }, [companies, search]);

  // How many directory entries share each name (any case, spaces and punctuation ignored).
  const nameCounts = useMemo(() => mortgageCompanyNameCounts(companies), [companies]);

  // Remove deletes the company permanently (SQL 143, the same rule as Mortgage Ops > Directory),
  // only when no claim, loss draft or check case uses it. When one does, the database refuses and
  // nothing changes: the API answers 409 mortgage_company_in_use with "This company is used by N files".
  const confirmRemove = async () => {
    if (!removeTarget) return;
    const target = removeTarget;
    const { error } = await supabase
      .from("mortgage_companies")
      .delete()
      .eq("id", target.id);
    setRemoveTarget(null);
    if (error) {
      const inUse = (error as { code?: string }).code === "mortgage_company_in_use";
      toast.error(inUse ? error.message : "We couldn't remove the mortgage company. Try again.");
      return;
    }
    toast.success(`${target.name} removed from directory`);
    void fetchCompanies();
  };

  const missing = useMemo(() => {
    const known = new Set(companies.map((c) => c.name.trim().toLowerCase()));
    return detected.filter((n) => !known.has(n.trim().toLowerCase()));
  }, [companies, detected]);

  const openNew = () => {
    setEditing(null);
    setPrefillName(undefined);
    setDialogOpen(true);
  };

  const openFromCheck = (name: string) => {
    setEditing(null);
    setPrefillName(name);
    setDialogOpen(true);
  };

  const openEdit = (c: MortgageCompanyRecord) => {
    setEditing(c);
    setPrefillName(undefined);
    setDialogOpen(true);
  };


  return (
    <Card>
      <CardHeader className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <CardTitle className="flex items-center gap-2">
            <Building2 className="h-5 w-5" />
            Mortgage Companies
          </CardTitle>
          <p className="text-xs text-muted-foreground mt-1">
            Source of truth for mortgage servicer contacts. Loss drafts auto-link by name —
            updates here flow to every claim instantly.
          </p>
        </div>
        <Button onClick={openNew} size="sm">
          <Plus className="h-4 w-4 mr-1" />
          Add Company
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        {externalSearch === undefined && (
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder="Search by company, contact, email or phone…"
              value={localSearch}
              onChange={(e) => setLocalSearch(e.target.value)}
              className="pl-9"
            />
          </div>
        )}

        {missing.length > 0 && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 space-y-2">
            <p className="text-xs font-medium text-amber-500 flex items-center gap-1.5">
              <Building2 className="h-3.5 w-3.5" />
              Found on checks but not in the directory ({missing.length})
            </p>
            <div className="flex flex-wrap gap-2">
              {missing.map((name) => (
                <Button
                  key={name}
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                  onClick={() => openFromCheck(name)}
                >
                  <Plus className="h-3 w-3 mr-1" />
                  {displayCase(name)}
                </Button>
              ))}
            </div>
          </div>
        )}


        {loading ? (
          <div className="py-12 text-center text-muted-foreground text-sm">Loading…</div>
        ) : filtered.length === 0 ? (
          <div className="py-12 text-center text-muted-foreground text-sm">
            {companies.length === 0
              ? "No mortgage companies yet. Add one to get started."
              : "No companies match your search."}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table className="min-w-[760px]">
              <TableHeader>
                <TableRow>
                  <TableHead>Company</TableHead>
                  <TableHead>Contact</TableHead>
                  <TableHead>Phone</TableHead>
                  <TableHead>Email</TableHead>
                  <TableHead>Address</TableHead>
                  <TableHead className="w-[96px]" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((c) => {
                  const addr = [c.address_line_1, c.address_line_2, c.address_line_3]
                    .filter(Boolean)
                    .join(", ");
                  return (
                    <TableRow key={c.id}>
                      <TableCell className="font-medium">
                        <div className="flex items-center gap-2">
                          <Building2 className="h-4 w-4 text-muted-foreground" />
                          {c.name}
                          {(nameCounts.get(mortgageCompanyNameKey(c.name)) ?? 0) > 1 && (
                            <span
                              className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-normal text-amber-500"
                              title="More than one directory entry has this name"
                            >
                              Duplicate
                            </span>
                          )}
                        </div>
                        {c.mortgage_site && (
                          <a
                            href={c.mortgage_site}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-[10px] text-primary hover:underline flex items-center gap-1 mt-0.5"
                          >
                            <Globe className="h-2.5 w-2.5" /> Portal
                          </a>
                        )}
                      </TableCell>
                      <TableCell className="text-sm">
                        {c.contact_name ? (
                          <span className="flex items-center gap-1.5">
                            <User className="h-3.5 w-3.5 text-muted-foreground" />
                            {c.contact_name}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-sm">
                        {c.phone ? (
                          <a
                            href={`tel:${c.phone.replace(/[^\d+]/g, "")}`}
                            className="flex items-center gap-1.5 hover:underline"
                          >
                            <Phone className="h-3.5 w-3.5 text-muted-foreground" />
                            {c.phone}
                            {c.phone_extension && ` x${c.phone_extension}`}
                          </a>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-sm">
                        {c.email ? (
                          <a
                            href={`mailto:${c.email}`}
                            className="flex items-center gap-1.5 hover:underline truncate max-w-[200px]"
                          >
                            <Mail className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                            <span className="truncate">{c.email}</span>
                          </a>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground max-w-[220px]">
                        {addr ? (
                          <span className="flex items-start gap-1.5">
                            <MapPin className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                            <span className="line-clamp-2">{addr}</span>
                          </span>
                        ) : (
                          "—"
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-1">
                          <Button variant="ghost" size="icon" onClick={() => openEdit(c)} aria-label="Edit company">
                            <Pencil className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="text-destructive hover:text-destructive"
                            onClick={() => setRemoveTarget(c)}
                            aria-label="Remove company from directory"
                            title="Remove from directory"
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>

      <AlertDialog open={!!removeTarget} onOpenChange={(o) => !o && setRemoveTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removeTarget?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This deletes this entry from the directory permanently. An entry that a claim, loss
              draft or check case uses cannot be removed. You can add it again later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmRemove}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <MortgageCompanyEditorDialog
        companies={companies}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        company={editing}
        initialName={prefillName}
        onSaved={() => {
          void fetchCompanies();
          void fetchDetected();
        }}
      />

    </Card>
  );
}

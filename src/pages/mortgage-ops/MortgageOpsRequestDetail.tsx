import { useEffect, useRef, useState, useCallback, lazy, Suspense } from "react";
import { mortgageSupabase as supabase, mortgageUsesAwsBackend } from "@/integrations/supabase/mortgageClient";
import {
  attachMortgageDeskFile,
  MORTGAGE_DESK_LOSS_DRAFT_SELECT,
  MORTGAGE_DESK_MONITORING_LABEL,
  mortgageDeskFilePath,
  mortgageDeskLossDraftClosed,
  mortgageDeskMonitoringConfirm,
  mortgageDeskMonitoringToast,
  mortgageDeskMonitoringType,
  postMortgageDeskMessage,
  setMortgageDeskMonitoring,
  showMortgageDeskMonitoringControl,
  updateMortgageDeskShipping,
  type MortgageDeskLossDraft,
  type MortgageDeskMonitoringType,
  type MortgageDeskWriteClient,
} from "@/lib/mortgageDeskWrites";
import {
  canReadMortgageDeskRequest,
  canReadMortgageDeskSharedLibrary,
  canWorkMortgageDeskRequest,
  defaultDeskSigners,
  deskSignatureStatusLabel,
  deskSignerStatusLabel,
  groupSharedLibraryDocuments,
  isDeskSignableFile,
  loadMortgageDeskSharedLibraryDocuments,
  loadMortgageDeskWorkspace,
  MORTGAGE_DESK_SHARED_LIBRARY_BUCKET,
  postMortgageDeskTimeline,
  sharedLibraryDocLabel,
  signMortgageDeskFile,
  type MortgageDeskCheck,
  type MortgageDeskFunctionsClient,
  type MortgageDeskSharedLibraryGroup,
  type MortgageDeskTimelineEntry,
} from "@/lib/mortgageDeskEsign";
import {
  canReadMortgageDeskAgentNotes,
  loadDeskAgentNotes,
  type MortgageDeskAgentNote,
} from "@/lib/mortgageDeskOversight";
import {
  MortgageDeskSignatureDialog,
  type MortgageDeskSignatureDocument,
} from "@/components/mortgage-ops/MortgageDeskSignatureDialog";
import { getFunctionErrorMessage } from "@/lib/edgeFunctionError";
import { useMortgageAuth } from "@/hooks/useMortgageAuth";
import { isPlatformOwner } from "@/lib/masterMerchant";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from "@/components/ui/dialog";
import { formatIssueDateDisplay } from "@/lib/issueDate";
const FieldPlacementEditor = lazy(() => import("@/components/claim-detail/FieldPlacementEditor").then((m) => ({ default: m.FieldPlacementEditor })));
import { toast } from "sonner";
import {
  Loader2,
  Send,
  FileText,
  Upload,
  Download,
  CheckCircle2,
  Building2,
  Home,
  User,
  DollarSign,
  Calendar,
  Hash,
  Phone,
  Mail,
  MapPin,
  Check,
} from "lucide-react";
import { choiceButtonClass } from "@/lib/ui/choiceButton";
import { formatDistanceToNow, format } from "date-fns";
import { SendCheckTrackingLinkButton } from "@/components/homeowner-ledger/SendCheckTrackingLinkButton";
import { VoidStampedCheckImage } from "@/components/mortgage-ops/VoidStampedCheckImage";
import { DeskSendHomeownerLinkButton } from "@/components/mortgage-ops/DeskSendHomeownerLinkButton";
import { LossDraftDocsManager } from "@/components/loss-draft/LossDraftDocsManager";
import { useAwsPollingFallback } from "@/hooks/useAwsPollingFallback";
import { isFirstPanelLoad, showPanelSpinner, stablePanelImages, type PanelCheckImages } from "@/lib/mortgageDeskPanelLoad";
import { displayCase } from "@/lib/displayCase";


// On AWS the Desk's tenant-facing writes go through the agent-gated server path
// (mortgage_desk_* RPCs, SQL 122); the Supabase backend keeps its direct writes.
const deskClient = supabase as unknown as MortgageDeskWriteClient;
// On AWS the Desk reads its request's check thread, files and signature
// requests, sends files for signature and posts timeline notes through
// /functions/v1/mortgage-desk-esign (SQL 124).
const deskEsignClient = supabase as unknown as MortgageDeskFunctionsClient;

interface Props {
  requestId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAction?: () => void;
}

interface CheckRow {
  id: string;
  tenant_id: string | null;
  claim_id: string | null;
  amount: number | null;
  check_number: string | null;
  carrier_name: string | null;
  payee_line: string | null;
  payee_address: string | null;
  property_address: string | null;
  issue_date: string | null;
  detected_claim_number: string | null;
  front_image_path: string | null;
  back_image_path: string | null;
  status: string | null;
  check_stage: string | null;
  funds_type: string | null;
  routing_number: string | null;
  account_number: string | null;
}

/** The Desk API's check (SQL 163, display fields only) as the page's check row; routing and account stay null. */
function deskCheckToRow(c: MortgageDeskCheck, tenantId: string | null): CheckRow {
  return {
    id: c.check_id,
    tenant_id: tenantId,
    claim_id: c.claim_id,
    amount: c.amount === null || c.amount === undefined ? null : Number(c.amount),
    check_number: c.check_number,
    carrier_name: c.carrier_name,
    payee_line: c.payee_line,
    payee_address: c.payee_address,
    property_address: c.property_address,
    issue_date: c.issue_date,
    detected_claim_number: c.detected_claim_number,
    front_image_path: c.front_image_path,
    back_image_path: c.back_image_path,
    status: c.status,
    check_stage: c.check_stage,
    funds_type: c.funds_type,
    routing_number: null,
    account_number: null,
  };
}

/** A homeowner timeline entry's label on the Desk's contact log. */
function timelineEntryLabel(e: MortgageDeskTimelineEntry): string {
  if (e.from_desk) return "Mortgage Desk";
  return e.actor_label || e.event_type.replace(/_/g, " ");
}

interface RequestRow {
  id: string;
  tenant_id: string;
  check_intake_item_id: string | null;
  claim_id: string | null;
  mortgage_company: string | null;
  mortgage_servicer: string | null;
  loan_number: string | null;
  status: string;
  note: string | null;
  work_notes: string | null;
  created_at: string;
  accepted_at: string | null;
  assigned_employee_id: string | null;
  policy_number: string | null;
  claim_number: string | null;
  insurance_company: string | null;
  loss_type: string | null;
  date_of_loss: string | null;
  homeowner_name: string | null;
  homeowner_email: string | null;
  homeowner_phone: string | null;
  homeowner_ssn_last_four: string | null;
  property_address: string | null;
  endorsement_order?: number | null;
  total_mortgagees?: number | null;
  predecessor_request_id?: string | null;
  check_sent_date?: string | null;
  check_received_back_date?: string | null;
  invoice_url?: string | null;
  invoice_sent_at?: string | null;
  invoice_recipient_email?: string | null;
  invoice_services_cents?: number | null;
  invoice_shipping_cents?: number | null;
  invoice_shipping_description?: string | null;
  invoice_notes?: string | null;
  invoice_number?: string | null;
  mail_to_name?: string | null;
  mail_to_address?: string | null;
  shipping_label_path?: string | null;
  shipping_label_name?: string | null;
  shipping_label_carrier?: string | null;
  shipping_label_tracking?: string | null;
  shipping_label_uploaded_at?: string | null;
}


interface SiblingRequestRow {
  id: string;
  mortgage_company: string | null;
  status: string;
  endorsement_order: number | null;
  check_sent_date: string | null;
  check_received_back_date: string | null;
  completed_at: string | null;
}


interface ClaimRow {
  id: string;
  claim_number: string | null;
  policyholder_name: string | null;
  policyholder_email: string | null;
  policyholder_phone: string | null;
  policyholder_address: string | null;
  loss_type: string | null;
  loss_date: string | null;
  loss_description: string | null;
  insurance_company: string | null;
  adjuster_name: string | null;
  adjuster_phone: string | null;
  adjuster_email: string | null;
  loan_number: string | null;
  policy_number: string | null;
}

interface CheckFileRow {
  id: string;
  file_name: string;
  file_path: string;
  category: string | null;
  description: string | null;
  created_at: string;
  source?: string | null;
  signature_request_id?: string | null;
}

interface LossDraftDoc {
  id: string;
  document_type: string;
  document_label: string;
  is_required: boolean;
  is_submitted: boolean;
  submitted_at: string | null;
  file_id: string | null;
  notes: string | null;
  file_path: string | null;
  file_name: string | null;
  signature_request_id: string | null;
  is_template_generated: boolean | null;
}

interface MessageRow {
  id: string;
  sender_id: string;
  body: string;
  created_at: string;
  is_deleted: boolean;
  /** AWS (SQL 124): the sender is the assigned agent, a mortgage agent or the platform owner. */
  from_desk?: boolean;
}

interface SigSigner {
  id: string;
  signer_name: string;
  signer_email: string;
  signer_type: string;
  status: string;
  signed_at: string | null;
  viewed_at: string | null;
  delivery_status: string | null;
}

interface SigRequest {
  id: string;
  document_name: string;
  document_path: string;
  status: string;
  created_at: string;
  final_pdf_path?: string | null;
  signature_signers: SigSigner[];
}

interface TenantRow { id: string; name: string | null; }

export function MortgageOpsRequestDetail({ requestId, open, onOpenChange, onAction }: Props) {
  const { user } = useMortgageAuth();
  const [loading, setLoading] = useState(false);
  const [req, setReq] = useState<RequestRow | null>(null);
  const [check, setCheck] = useState<CheckRow | null>(null);
  const [claim, setClaim] = useState<ClaimRow | null>(null);
  const [tenant, setTenant] = useState<TenantRow | null>(null);
  const [images, setImages] = useState<{ front?: string; back?: string }>({});
  const [files, setFiles] = useState<CheckFileRow[]>([]);
  const [libraryDocs, setLibraryDocs] = useState<
    { id: string; file_name: string; file_path: string; bucket: string; doc_type: string | null }[]
  >([]);
  // AWS: every check tenant's auto-shared library documents (SQL 156), grouped by company; null = not loaded,
  // and the single-tenant list above is shown instead.
  const [sharedLibrary, setSharedLibrary] = useState<MortgageDeskSharedLibraryGroup[] | null>(null);
  // AWS: Tenant Management's private notes to the assigned agent (SQL 158 f); only that agent and the platform owner.
  const [agentNotes, setAgentNotes] = useState<MortgageDeskAgentNote[]>([]);
  // AWS: the claim's homeowner timeline (SQL 163), so the agent sees the contact already logged (owner 2026-11-12:
  // "notes should show on the mortgage agents side as well so they know they made contact").
  const [homeownerTimeline, setHomeownerTimeline] = useState<MortgageDeskTimelineEntry[]>([]);
  const [lossDocs, setLossDocs] = useState<LossDraftDoc[]>([]);
  const [lossDraftId, setLossDraftId] = useState<string | null>(null);
  // SQL 166: the loss draft's monitoring type and the escrow / draw fields the switch warns with (AWS only).
  const [lossDraft, setLossDraft] = useState<MortgageDeskLossDraft | null>(null);
  const [monitoringTarget, setMonitoringTarget] = useState<MortgageDeskMonitoringType | null>(null);
  const [settingMonitoring, setSettingMonitoring] = useState(false);
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [sigRequests, setSigRequests] = useState<SigRequest[]>([]);
  const [siblings, setSiblings] = useState<SiblingRequestRow[]>([]);
  const [savingDates, setSavingDates] = useState(false);
  const [draft, setDraft] = useState("");

  const [posting, setPosting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadDesc, setUploadDesc] = useState("");
  const [uploadForSignature, setUploadForSignature] = useState(true);

  const [updateKind, setUpdateKind] = useState<"mortgage_followup" | "mortgage_update">("mortgage_followup");
  const [updateNote, setUpdateNote] = useState("");
  const [postingUpdate, setPostingUpdate] = useState(false);

  // Invoice draft state — auto-populated when request is completed.
  const [invoiceServices, setInvoiceServices] = useState<string>("10.00");
  const [invoiceShipping, setInvoiceShipping] = useState<string>("");
  const [invoiceShippingDesc, setInvoiceShippingDesc] = useState<string>("2-Day shipping label");
  const [invoiceRecipient, setInvoiceRecipient] = useState<string>("");
  const [invoiceNotes, setInvoiceNotes] = useState<string>("");
  const [invoiceBusy, setInvoiceBusy] = useState(false);

  // Shipping / mail-to state (visible to the tenant on their loss draft)
  const [mailToName, setMailToName] = useState("");
  const [mailToAddress, setMailToAddress] = useState("");
  const [shipCarrier, setShipCarrier] = useState("");
  const [shipTracking, setShipTracking] = useState("");
  const [savingShipping, setSavingShipping] = useState(false);
  const [uploadingLabel, setUploadingLabel] = useState(false);



  // Field-placement flow (mirrors Freedom CRM's SignatureRequests dialog).
  // When a signature PDF is uploaded, we hold it here and show the placer
  // dialog before actually dispatching the e-sign request.
  const [placerOpen, setPlacerOpen] = useState(false);
  const [pendingDoc, setPendingDoc] = useState<{
    path: string;
    url: string;
    fileName: string;
    lossDraftDocId?: string;
    documentLabel?: string;
  } | null>(null);
  const [placedFields, setPlacedFields] = useState<any[]>([]);
  const [sending, setSending] = useState(false);

  // Desk e-sign (AWS, SQL 124): the document being sent from the Desk dialog.
  const [deskSigDoc, setDeskSigDoc] = useState<MortgageDeskSignatureDocument | null>(null);
  const [deskSigOpen, setDeskSigOpen] = useState(false);
  const platformOwner = isPlatformOwner(user?.email, user?.id);
  const sharedLibraryPaths = new Set((sharedLibrary ?? []).flatMap((g) => g.documents.map((d) => d.file_path)));
  const attachedLibraryDocs = libraryDocs.filter((d) => !sharedLibraryPaths.has(d.file_path));

  // The request this panel currently shows. Only the first load of a request shows the spinner: the panel also
  // reloads on a timer (every 12 s on AWS), on new messages and after every action, and swapping the whole panel
  // for a spinner each time threw away the scroll position and whatever the agent was typing.
  const shownRequestId = useRef<string | null>(null);
  // Check images that failed to draw: the next refresh gives them a freshly signed URL (a drawn image keeps its own).
  const failedImages = useRef<{ front?: boolean; back?: boolean }>({});

  const load = useCallback(async () => {
    if (!requestId) return;
    const firstLoad = isFirstPanelLoad(shownRequestId.current, requestId);
    if (firstLoad) setLoading(true);
    try {
      const { data: r, error: rErr } = await supabase
        .from("mortgage_handling_requests")
        .select("*")
        .eq("id", requestId)
        .maybeSingle();
      if (rErr || !r) throw rErr || new Error("not found");
      setReq(r as RequestRow);
      shownRequestId.current = requestId;
      // Re-read below when the request has a check; never another request's loss draft.
      if (!r.check_intake_item_id) setLossDraft(null);

      // Check for other billed requests on the same claim to determine fee
      const { count: siblingCount } = await supabase
        .from("mortgage_handling_requests")
        .select("id", { count: 'exact', head: true })
        .eq("claim_id", r.claim_id)
        .eq("billing_status", "billed")
        .neq("id", r.id);

      const defaultFeeCents = (siblingCount ?? 0) > 0 ? 500 : 1000;

      // Hydrate the invoice and shipping fields from stored values (or defaults) when the request is first shown only:
      // a refresh must not overwrite what the agent is typing in them.
      if (firstLoad) {
        const rr = r as any;
        setInvoiceServices(((rr.invoice_services_cents ?? defaultFeeCents) / 100).toFixed(2));
        setInvoiceShipping(rr.invoice_shipping_cents ? (rr.invoice_shipping_cents / 100).toFixed(2) : "");
        setInvoiceShippingDesc(rr.invoice_shipping_description || "2-Day shipping label");
        setInvoiceRecipient(rr.invoice_recipient_email || "");
        setInvoiceNotes(rr.invoice_notes || "");
        setMailToName(rr.mail_to_name || rr.mortgage_company || "");
        setMailToAddress(rr.mail_to_address || "");
        setShipCarrier(rr.shipping_label_carrier || "");
        setShipTracking(rr.shipping_label_tracking || "");
        failedImages.current = {};
      }
      // The check images this load ends with; set once at the end so they never blink out in between.
      let freshImages: PanelCheckImages = {};



      const tenantP = supabase.from("tenants").select("id,name").eq("id", r.tenant_id).maybeSingle();
      const checkP = r.check_intake_item_id
        ? supabase
            .from("check_intake_items")
            .select(
              "id,tenant_id,claim_id,amount,check_number,carrier_name,payee_line,payee_address,property_address,issue_date,detected_claim_number,front_image_path,back_image_path,status,check_stage,funds_type,routing_number,account_number"
            )
            .eq("id", r.check_intake_item_id)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null } as any);
      const claimP = r.claim_id
        ? supabase
            .from("claims")
            .select(
              "id,claim_number,policyholder_name,policyholder_email,policyholder_phone,policyholder_address,loss_type,loss_date,loss_description,insurance_company,adjuster_name,adjuster_phone,adjuster_email,loan_number,policy_number"
            )
            .eq("id", r.claim_id)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null } as any);

      const [tRes, cRes, clRes] = await Promise.all([tenantP, checkP, claimP]);
      setTenant((tRes.data as TenantRow) || null);
      // The check this load ends with; set once below. On AWS the agent cannot read the tenant's check row and the Desk
      // API returns it a moment later: setting "no check" in between took the whole check card off the screen and put
      // it back on every refresh.
      let nextCheck: CheckRow | null = (cRes.data as CheckRow) || null;
      setClaim((clRes.data as ClaimRow) || null);

      if (r.check_intake_item_id) {
        // Signed image URLs
        const { data: img } = await supabase.functions.invoke("get-check-image-urls", {
          body: { checkId: r.check_intake_item_id, check_id: r.check_intake_item_id },
        });
        const front = img?.frontUrl || img?.front_url;
        const back = img?.backUrl || img?.back_url;
        if (front || back) freshImages = { front, back };

        if (!mortgageUsesAwsBackend) {
        const { data: fRows } = await supabase
          .from("check_files")
          .select("id,file_name,file_path,category,description,created_at")
          .eq("check_intake_item_id", r.check_intake_item_id)
          .order("created_at", { ascending: false });
        setFiles((fRows as CheckFileRow[]) || []);
        }

        // Documents auto-shared from the tenant's Document Library
        const { data: libRows } = await supabase
          .from("mortgage_request_library_documents" as any)
          .select("id,file_name,file_path,bucket,doc_type")
          .eq("request_id", r.id)
          .order("created_at", { ascending: true });
        setLibraryDocs((libRows as any[]) || []);

        // AWS: the library documents of every tenant on the check (the requesting tenant first, then partners).
        // On any refusal or error the single-tenant list above stays. Set once (never emptied first), so the section
        // does not blink out on a refresh; a refresh that fails keeps the list already shown.
        if (mortgageUsesAwsBackend && canReadMortgageDeskSharedLibrary(r, user?.id, isPlatformOwner(user?.email, user?.id))) {
          const { data: shared } = await loadMortgageDeskSharedLibraryDocuments(deskEsignClient, r.id);
          if (shared) setSharedLibrary(groupSharedLibraryDocuments(shared));
          else if (firstLoad) setSharedLibrary(null);
        } else {
          setSharedLibrary(null);
        }

        // AWS: Tenant Management's notes to the agent this request is assigned to (SQL 158; nobody else may read them).
        if (mortgageUsesAwsBackend && canReadMortgageDeskAgentNotes(r, user?.id, isPlatformOwner(user?.email, user?.id))) {
          const { data: notes } = await loadDeskAgentNotes(deskEsignClient, r.id);
          if (notes) setAgentNotes(notes);
          else if (firstLoad) setAgentNotes([]);
        } else {
          setAgentNotes([]);
        }



        // Loss draft docs
        const { data: ldt } = await supabase
          .from("loss_draft_tracking")
          .select(MORTGAGE_DESK_LOSS_DRAFT_SELECT)
          .eq("check_intake_item_id", r.check_intake_item_id)
          .maybeSingle();
        setLossDraft(ldt?.id ? (ldt as unknown as MortgageDeskLossDraft) : null);
        if (ldt?.id) {
          setLossDraftId(ldt.id);
          const { data: docs } = await supabase
            .from("loss_draft_documents")
            .select("id,document_type,document_label,is_required,is_submitted,submitted_at,file_id,notes,file_path,file_name,signature_request_id,is_template_generated" as any)
            .eq("loss_draft_id", ldt.id)
            .order("created_at", { ascending: true });
          setLossDocs((docs as unknown as LossDraftDoc[]) || []);
        } else {
          setLossDraftId(null);
          setLossDocs([]);
        }

        if (!mortgageUsesAwsBackend) {
        const { data: msgs } = await supabase
          .from("check_messages")
          .select("id,sender_id,body,created_at,is_deleted")
          .eq("check_id", r.check_intake_item_id)
          .order("created_at", { ascending: true });
        setMessages(((msgs as MessageRow[]) || []).filter((m) => !m.is_deleted));
        }
      }

      if (mortgageUsesAwsBackend) {
        // The agent cannot read the tenant's check_messages, check_files or
        // signature_requests on AWS: SQL 124 reads them for the assigned agent
        // (or the platform owner) while the request is in progress or completed.
        if (r.check_intake_item_id && canReadMortgageDeskRequest(r, user?.id, isPlatformOwner(user?.email, user?.id))) {
          const { data: ws, error: wsErr } = await loadMortgageDeskWorkspace(deskEsignClient, r.id);
          if (wsErr && firstLoad) toast.error(wsErr);
          setFiles(((ws?.check_files || []) as CheckFileRow[]).slice().reverse());
          setMessages((ws?.messages || []).map((m) => ({ ...m, sender_id: m.sender_id || "", is_deleted: false })));
          setSigRequests((ws?.signature_requests || []).slice().reverse().map((sr) => ({
            ...sr,
            signature_signers: (sr.signers || []) as SigSigner[],
          })));
          // SQL 163: the agent cannot read the tenant's check row, so the Desk API returns it (display fields only, never
          // routing or account numbers) with 60-second image URLs (owner 2026-11-12: "The check should be linked").
          if (ws?.check) {
            if (!cRes.data) nextCheck = deskCheckToRow(ws.check, r.tenant_id);
            if (ws.check.front_url || ws.check.back_url) {
              freshImages = { front: ws.check.front_url || undefined, back: ws.check.back_url || undefined };
            }
          }
          setHomeownerTimeline(ws?.homeowner_timeline || []);
        } else {
          setFiles([]);
          setMessages([]);
          setSigRequests([]);
          setHomeownerTimeline([]);
        }
      } else if (r.claim_id) {
      // Signature requests for this claim
        const { data: sigs } = await supabase
          .from("signature_requests")
          .select("id,document_name,document_path,status,created_at,signature_signers(id,signer_name,signer_email,signer_type,status,signed_at,viewed_at,delivery_status)")
          .eq("claim_id", r.claim_id)
          .order("created_at", { ascending: false });
        setSigRequests((sigs as SigRequest[]) || []);
      } else {
        setSigRequests([]);
      }

      setCheck(nextCheck);

      // A new signature for an image already drawn keeps the one on screen; a refresh that returned no image keeps them too.
      const failed = failedImages.current;
      if (firstLoad || freshImages.front || freshImages.back) {
        setImages((shown) => (firstLoad ? freshImages : stablePanelImages(shown, freshImages, failed)));
        failedImages.current = {};
      }

      // Sibling mortgage requests on the same check (two-mortgagee sequencing)
      if (r.check_intake_item_id) {
        const { data: sibs } = await supabase
          .from("mortgage_handling_requests")
          .select("id,mortgage_company,status,endorsement_order,check_sent_date,check_received_back_date,completed_at" as any)
          .eq("check_intake_item_id", r.check_intake_item_id)
          .order("created_at", { ascending: true });
        setSiblings(((sibs as any[]) || []) as SiblingRequestRow[]);
      } else {
        setSiblings([]);
      }

    } catch (e: any) {
      // A background refresh that fails keeps what is on screen and says nothing; the next one tries again.
      if (firstLoad) toast.error(e?.message || "Failed to load request");
    } finally {
      if (firstLoad) setLoading(false);
    }
  }, [requestId, user?.id, user?.email]);

  useEffect(() => {
    if (open && requestId) void load();
  }, [open, requestId, load]);

  // Realtime subscribe to messages (Supabase). AWS staging polls via useAwsPollingFallback.
  useAwsPollingFallback(!!open && !!check?.id, load, 12_000);

  useEffect(() => {
    if (!open || !check?.id) return;
    const ch = supabase
      .channel(`mops-msg-${check.id}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "check_messages", filter: `check_id=eq.${check.id}` },
        () => void load()
      )
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
  }, [open, check?.id, load]);

  const postMessage = async () => {
    if (!draft.trim() || !req?.check_intake_item_id || !user?.id || !req?.id) return;
    setPosting(true);
    const { error } = await postMortgageDeskMessage(deskClient, mortgageUsesAwsBackend, {
      requestId: req.id,
      checkId: req.check_intake_item_id,
      senderId: user.id,
      body: draft.trim(),
    });
    setPosting(false);
    if (error) {
      toast.error(error.message);
      return;
    }
    setDraft("");
    toast.success("Update sent to tenant");
    void load();
  };

  // ---- Shipping / mail-to (tenant-visible) ----------------------------------

  const prefillMailToFromDirectory = async () => {
    const name = (mailToName || req?.mortgage_company || "").trim();
    if (!name) {
      toast.error("Enter the mortgage company name first");
      return;
    }
    const { data } = await supabase
      .from("mortgage_companies")
      .select("name,address_line_1,address_line_2,address_line_3,address_line_4,address_line_5")
      .ilike("name", `%${name}%`)
      .limit(1)
      .maybeSingle();
    if (!data) {
      toast.error("No directory match — enter the address manually");
      return;
    }
    const lines = [
      (data as any).address_line_1,
      (data as any).address_line_2,
      (data as any).address_line_3,
      (data as any).address_line_4,
      (data as any).address_line_5,
    ].filter(Boolean);
    if (!lines.length) {
      toast.error("Directory has no address for this company");
      return;
    }
    setMailToName((data as any).name || name);
    setMailToAddress(lines.join("\n"));
    toast.success("Address pulled from the mortgage directory");
  };

  const saveShippingDetails = async (opts?: { silent?: boolean }) => {
    if (!req) return;
    setSavingShipping(true);
    try {
      const { error } = await updateMortgageDeskShipping(deskClient, mortgageUsesAwsBackend, {
        requestId: req.id,
        senderId: user?.id ?? null,
        fields: {
          mail_to_name: mailToName.trim() || null,
          mail_to_address: mailToAddress.trim() || null,
          shipping_label_carrier: shipCarrier.trim() || null,
          shipping_label_tracking: shipTracking.trim() || null,
        },
      });
      if (error) throw error;
      if (!opts?.silent) toast.success("Shipping details saved — visible to the tenant");
      void load();
      onAction?.();
    } catch (e: any) {
      toast.error(e?.message || "Failed to save shipping details");
    } finally {
      setSavingShipping(false);
    }
  };

  const uploadShippingLabel = async (file: File) => {
    // The request's check id, as uploadDoc takes it: on AWS the agent cannot read the tenant's check row, and the
    // workspace check (SQL 163) may be absent.
    const checkId = check?.id || req?.check_intake_item_id;
    if (!req || !checkId || !user?.id) {
      toast.error("A check must be linked before uploading a label");
      return;
    }
    // AWS (SQL 122): only the agent assigned to an in-progress request may place a Desk file
    // (storage-write-auth.mjs mortgage_desk grant) and attach it. Refuse before uploading anything.
    if (mortgageUsesAwsBackend && !canWorkMortgageDeskRequest(req, user.id, false)) {
      toast.error("Only the agent assigned to this in-progress request can upload a shipping label");
      return;
    }
    setUploadingLabel(true);
    try {
      const path = mortgageDeskFilePath(checkId, file.name, "label-");
      const { error: upErr } = await supabase.storage
        .from("claim-files")
        .upload(path, file, { contentType: file.type, upsert: false });
      if (upErr) throw upErr;

      // The label is also a check document the tenant can open (and, on AWS,
      // the record that lets the tenant sign its download URL).
      const { error: attachErr } = await attachMortgageDeskFile(deskClient, mortgageUsesAwsBackend, {
        requestId: req.id,
        checkId,
        senderId: user.id,
        fileName: file.name,
        filePath: path,
        fileType: file.type || null,
        fileSize: file.size,
        category: "mortgage_ops_shipping_label",
        description: "Shipping label",
      });
      if (attachErr) throw attachErr;

      const { error: updErr } = await updateMortgageDeskShipping(deskClient, mortgageUsesAwsBackend, {
        requestId: req.id,
        senderId: user.id,
        fields: {
          shipping_label_path: path,
          shipping_label_name: file.name,
          shipping_label_carrier: shipCarrier.trim() || null,
          shipping_label_tracking: shipTracking.trim() || null,
          mail_to_name: mailToName.trim() || null,
          mail_to_address: mailToAddress.trim() || null,
        },
      });
      if (updErr) throw updErr;

      const { error: msgErr } = await postMortgageDeskMessage(deskClient, mortgageUsesAwsBackend, {
        requestId: req.id,
        checkId,
        senderId: user.id,
        body: `🏷️ Mortgage Ops uploaded a shipping label${shipCarrier ? ` (${shipCarrier})` : ""}${shipTracking ? ` · tracking ${shipTracking}` : ""}. Download it from the Mortgage Desk card on this loss draft.`,
      });
      if (msgErr) toast.error("Label saved, but the tenant message was not posted", { description: msgErr.message });

      toast.success("Shipping label uploaded — tenant can download it");
      void load();
      onAction?.();
    } catch (e: any) {
      toast.error(e?.message || "Label upload failed");
    } finally {
      setUploadingLabel(false);
    }
  };

  const openShippingLabel = async () => {
    if (!req?.shipping_label_path) return;
    if (mortgageUsesAwsBackend) {
      // AWS: the agent cannot read the check's check_files row, so /storage/sign (storage.mjs) answers
      // 403 storage_forbidden. The Desk API signs Desk paths instead (SQL 124 e), as downloadFile does.
      const { signedUrl, error: signErr } = await signMortgageDeskFile(deskEsignClient, {
        requestId: req.id,
        path: req.shipping_label_path,
      });
      if (signErr || !signedUrl) {
        toast.error(signErr || "Could not open label");
        return;
      }
      window.open(signedUrl, "_blank", "noopener");
      return;
    }
    const { data, error } = await supabase.storage
      .from("claim-files")
      .createSignedUrl(req.shipping_label_path, 3600);
    if (error || !data?.signedUrl) {
      toast.error(error?.message || "Could not open label");
      return;
    }
    window.open(data.signedUrl, "_blank", "noopener");
  };


  // Mortgage-ops work is billed to the tenant's monthly usage totals (not a
  // per-request contractor invoice). Ops still records the actual shipping
  // label cost here so the end-of-month sweep pulls the right amount.
  const saveShippingCost = async () => {
    if (!req) return;
    const shipping = invoiceShipping ? Math.round(parseFloat(invoiceShipping) * 100) : 0;
    setInvoiceBusy(true);
    try {
      const { error } = await supabase
        .from("mortgage_handling_requests")
        .update({
          invoice_services_cents: Math.round(parseFloat(invoiceServices) * 100),
          invoice_shipping_cents: shipping,
          invoice_shipping_description: invoiceShippingDesc || "2-Day shipping label",
          invoice_notes: invoiceNotes.trim() || null,
        } as any)
        .eq("id", req.id);
      if (error) throw error;
      toast.success("Saved — tenant will be billed at month end");
      void load();
    } catch (e: any) {
      toast.error(e?.message || "Failed to save shipping cost");
    } finally {
      setInvoiceBusy(false);
    }
  };

  const uploadDoc = async (file: File) => {
    // The request's check id: on AWS the agent cannot read the tenant's check row.
    const checkId = check?.id || req?.check_intake_item_id;
    if (!checkId || !user?.id || !req?.id) return;
    setUploading(true);
    try {
      const path = mortgageDeskFilePath(checkId, file.name);
      const { error: upErr } = await supabase.storage
        .from("claim-files")
        .upload(path, file, { contentType: file.type, upsert: false });
      if (upErr) throw upErr;

      const { error: insErr } = await attachMortgageDeskFile(deskClient, mortgageUsesAwsBackend, {
        requestId: req.id,
        checkId,
        senderId: user.id,
        fileName: file.name,
        filePath: path,
        fileType: file.type || null,
        fileSize: file.size,
        category: uploadForSignature ? "mortgage_ops_signature" : "mortgage_ops",
        description: uploadDesc || null,
      });
      if (insErr) throw insErr;

      const homeownerEmail = req?.homeowner_email || claim?.policyholder_email;
      const homeownerName = req?.homeowner_name || claim?.policyholder_name;
      const isPdf = /\.pdf$/i.test(file.name);

      // AWS (SQL 124): a PDF or DOCX for signature opens the Desk's send dialog
      // (fields, then signers), exactly as a tenant sends from Files.
      if (mortgageUsesAwsBackend && uploadForSignature && isDeskSignableFile(path)) {
        openDeskSignature({ name: file.name, path, file });
        toast.success("Document uploaded — place signature fields, then add signers and send.");
        setUploadDesc("");
        void load();
        return;
      }

      // Signature PDF with a valid homeowner recipient → open the field
      // placer instead of dispatching immediately. Same UX as Freedom CRM.
      if (uploadForSignature && req?.claim_id && homeownerEmail && homeownerName && isPdf) {
        const { data: signed } = await supabase.storage
          .from("claim-files")
          .createSignedUrl(path, 3600);
        if (signed?.signedUrl) {
          setPendingDoc({ path, url: signed.signedUrl, fileName: file.name });
          setPlacedFields([]);
          setPlacerOpen(true);
          toast.success("Document uploaded — place signature fields, then send.");
          setUploadDesc("");
          void load();
          return;
        }
      }

      // Non-PDF / no homeowner / not-for-signature → attach + notify tenant.
      const { error: noticeErr } = await postMortgageDeskMessage(deskClient, mortgageUsesAwsBackend, {
        requestId: req.id,
        checkId,
        senderId: user.id,
        body: uploadForSignature
          ? `📄 Mortgage Ops uploaded a document for homeowner signature: "${file.name}"${uploadDesc ? ` — ${uploadDesc}` : ""}. ${req?.claim_id ? "Missing homeowner email or non-PDF — please route via your signature workflow." : "Please forward to the homeowner via your signature workflow."}`
          : `📎 Mortgage Ops attached a document: "${file.name}"${uploadDesc ? ` — ${uploadDesc}` : ""}.`,
      });
      if (noticeErr) toast.error("Document saved, but the tenant message was not posted", { description: noticeErr.message });

      setUploadDesc("");
      toast.success("Document uploaded");
      void load();
    } catch (e: any) {
      toast.error(e?.message || "Upload failed");
    } finally {
      setUploading(false);
    }
  };

  const sendPlacedSignatureRequest = async () => {
    if (!pendingDoc || !check?.id || !user?.id || !req?.claim_id) return;
    const homeownerEmail = req?.homeowner_email || claim?.policyholder_email;
    const homeownerName = req?.homeowner_name || claim?.policyholder_name;
    if (!homeownerEmail || !homeownerName) {
      toast.error("Missing homeowner email or name");
      return;
    }
    setSending(true);
    try {
      const { data: sigReq, error: sigErr } = await supabase
        .from("signature_requests")
        .insert({
          claim_id: req.claim_id,
          check_intake_item_id: check?.id ?? null,
          document_name: pendingDoc.fileName,
          document_path: pendingDoc.path,
          document_type: "authorization",
          field_data: placedFields as any,
          status: "draft",
        })
        .select("id")
        .single();
      if (sigErr || !sigReq?.id) throw sigErr || new Error("Failed to create signature request");

      // Link the source attachment row (the unsigned upload) to this request
      // so completion can drop the SIGNED PDF into the same Attachments list.
      if (check?.id) {
        await supabase
          .from("check_files")
          .update({ signature_request_id: sigReq.id })
          .eq("check_intake_item_id", check.id)
          .eq("file_path", pendingDoc.path);
      }

      const { error: signerErr } = await supabase.from("signature_signers").insert({
        signature_request_id: sigReq.id,
        signer_name: homeownerName,
        signer_email: homeownerEmail,
        signer_type: "policyholder",
        signing_order: 1,
      });
      if (signerErr) throw signerErr;

      const { error: sendErr } = await supabase.functions.invoke("send-signature-request", {
        body: { requestId: sigReq.id, skipEmail: false, senderOverride: "checksops" },
      });
      if (sendErr) throw sendErr;

      // If this document was generated/attached from the loss-draft docs list,
      // link the signature request back so status shows on the doc row.
      if (pendingDoc.lossDraftDocId) {
        await supabase
          .from("loss_draft_documents")
          .update({ signature_request_id: sigReq.id } as any)
          .eq("id", pendingDoc.lossDraftDocId);
      }

      await postMortgageDeskMessage(deskClient, mortgageUsesAwsBackend, {
        requestId: req.id,
        checkId: check.id,
        senderId: user.id,
        body: `📄 Mortgage Ops sent "${pendingDoc.fileName}" to ${homeownerName} (${homeownerEmail}) for e-signature with ${placedFields.length} placed field${placedFields.length === 1 ? "" : "s"}. Status will update in the Signature requests panel.`,
      });

      toast.success("Sent to homeowner for signature");
      setPlacerOpen(false);
      setPendingDoc(null);
      setPlacedFields([]);
      void load();
    } catch (e: any) {
      toast.error(e?.message || "Failed to send for signature");
    } finally {
      setSending(false);
    }
  };

  const openDeskSignature = (doc: MortgageDeskSignatureDocument) => {
    setDeskSigDoc(doc);
    setDeskSigOpen(true);
  };

  const downloadFile = async (path: string, name: string) => {
    if (mortgageUsesAwsBackend && req?.id) {
      // AWS: the Desk's files are signed by SQL 124 (e), which also covers signed PDFs.
      const { signedUrl, error: signErr } = await signMortgageDeskFile(deskEsignClient, { requestId: req.id, path, download: name });
      if (signErr || !signedUrl) {
        toast.error(signErr || "Could not open file");
        return;
      }
      window.open(signedUrl, "_blank", "noopener");
      return;
    }
    const { data, error } = await supabase.storage
      .from("claim-files")
      .createSignedUrl(path, 300, { download: name });
    if (error || !data?.signedUrl) {
      toast.error("Could not open file");
      return;
    }
    window.open(data.signedUrl, "_blank", "noopener");
  };

  const downloadFromBucket = async (bucket: string, path: string, name: string) => {
    const { data, error } = await supabase.storage
      .from(bucket || "tenant-documents")
      .createSignedUrl(path, 300, { download: name });
    if (error || !data?.signedUrl) {
      toast.error("Could not open file");
      return;
    }
    window.open(data.signedUrl, "_blank", "noopener");
  };

  const updateEndorsementDate = async (field: "check_sent_date" | "check_received_back_date") => {
    if (!req?.id) return;
    setSavingDates(true);
    const { error } = await updateMortgageDeskShipping(deskClient, mortgageUsesAwsBackend, {
      requestId: req.id,
      senderId: user?.id ?? null,
      fields: { [field]: new Date().toISOString() },
    });
    setSavingDates(false);
    if (error) {
      toast.error(error.message);
      return;
    }
    toast.success(field === "check_sent_date" ? "Marked check sent to mortgage" : "Marked check received back");
    void load();
    onAction?.();
  };

  const postMortgageUpdate = async () => {
    if (mortgageUsesAwsBackend && req?.id && updateNote.trim()) {
      // SQL 124 aws_mortgage_desk_post_timeline: claim, check and tenant come from the request.
      setPostingUpdate(true);
      const { error: tlErr } = await postMortgageDeskTimeline(
        deskEsignClient,
        { requestId: req.id, kind: updateKind, note: updateNote },
        (err) => getFunctionErrorMessage(err, "Could not post to the timeline"),
      );
      setPostingUpdate(false);
      if (tlErr) {
        toast.error(tlErr);
        return;
      }
      setUpdateNote("");
      toast.success("Posted to homeowner timeline");
      onAction?.();
      // Refresh the contact log (SQL 163) so the new entry shows under the form.
      void load();
      return;
    }
    if (!req?.claim_id || !updateNote.trim()) {
      toast.error("Add a note first");
      return;
    }
    setPostingUpdate(true);
    const { error } = await supabase.from("homeowner_ledger_events").insert({
      tenant_id: req.tenant_id,
      claim_id: req.claim_id,
      event_type: updateKind,
      occurred_at: new Date().toISOString(),
      actor_label: updateKind === "mortgage_followup"
        ? `Called ${req.mortgage_company || "mortgage company"}`
        : "Mortgage Ops update",
      payload_json: { note: updateNote.trim(), mortgage_company: req.mortgage_company },
      created_by: user?.id ?? null,
    } as any);
    setPostingUpdate(false);
    if (error) {
      toast.error(error.message);
      return;
    }
    setUpdateNote("");
    toast.success("Posted to homeowner timeline");
    onAction?.();
  };


  // Two-mortgagee sequencing (mirrors Loss Draft banner)
  const isMulti = (req?.total_mortgagees ?? 0) === 2 || siblings.length >= 2;
  const myOrder = req?.endorsement_order ?? null;
  const firstSibling = siblings.find((s) => s.endorsement_order === 1) || (siblings.length >= 2 ? siblings[0] : null);
  const firstReturned = !!firstSibling?.check_received_back_date;

  // SQL 122 / 124 working rule: in progress, and the assigned agent or the platform owner.
  const canWork = canWorkMortgageDeskRequest(req, user?.id, platformOwner);
  // SQL 166: Monitored / Not Monitored, only on AWS, while the request is workable and has a loss draft.
  const showMonitoring = showMortgageDeskMonitoringControl(mortgageUsesAwsBackend, canWork, lossDraft);
  const currentMonitoring = mortgageDeskMonitoringType(lossDraft);
  const monitoringConfirm = monitoringTarget ? mortgageDeskMonitoringConfirm(monitoringTarget, lossDraft) : null;

  const confirmSetMonitoring = async () => {
    if (!req || !monitoringTarget) return;
    setSettingMonitoring(true);
    try {
      const { data, error } = await setMortgageDeskMonitoring(deskClient, mortgageUsesAwsBackend, {
        requestId: req.id,
        monitoringType: monitoringTarget,
      });
      if (error) {
        toast.error(error.message || "Could not change monitoring");
        return;
      }
      const shown = mortgageDeskMonitoringToast(data);
      toast.success(shown.title, shown.description ? { description: shown.description } : undefined);
      setMonitoringTarget(null);
      onAction?.();
      await load();
    } finally {
      setSettingMonitoring(false);
    }
  };
  const homeownerName = req?.homeowner_name || claim?.policyholder_name || "";
  const homeownerEmail = req?.homeowner_email || claim?.policyholder_email || "";


  return (
    <>
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full sm:max-w-2xl overflow-y-auto">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2">
            <Building2 className="h-5 w-5 text-primary" />
            Mortgage Handling Request
          </SheetTitle>
        </SheetHeader>

        {showPanelSpinner({ loading, loadedRequestId: req?.id ?? null, requestId }) || !req ? (
          <div className="py-16 flex justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <div className="mt-4 space-y-5">
            {/* Header block */}
            <Card>
              <CardContent className="pt-4 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="font-semibold">
                    {req.mortgage_company || req.mortgage_servicer || "Mortgage company"}
                  </div>
                  <Badge variant={req.status === "requested" ? "default" : "secondary"}>
                    {req.status}
                  </Badge>
                </div>
                <div className="text-xs text-muted-foreground">
                  Tenant: <span className="font-medium text-foreground">{tenant?.name || req.tenant_id.slice(0, 8)}</span>
                  {" · "}Requested {formatDistanceToNow(new Date(req.created_at), { addSuffix: true })}
                </div>
                {req.loan_number && (
                  <div className="text-sm"><Hash className="h-3 w-3 inline mr-1" />Loan #: <span className="font-medium">{req.loan_number}</span></div>
                )}
                {req.note && (
                  <div className="text-xs bg-muted/40 rounded p-2 whitespace-pre-wrap">
                    <span className="text-muted-foreground">Tenant note: </span>{req.note}
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Two-mortgagee sequencing banner */}
            {isMulti && (
              <Card className={
                myOrder === 2 && !firstReturned
                  ? "border-amber-500/40 bg-amber-500/5"
                  : "border-blue-500/40 bg-blue-500/5"
              }>
                <CardContent className="pt-4 space-y-2 text-sm">
                  <div className="font-semibold flex items-center gap-2">
                    <Building2 className="h-4 w-4" />
                    {myOrder === 1
                      ? "1st of 2 mortgagees on this check"
                      : myOrder === 2
                      ? "2nd of 2 mortgagees on this check"
                      : "Two mortgagees on this check"}
                  </div>
                  {myOrder === 1 && (
                    <div className="text-xs text-muted-foreground">
                      Send this check to the 1st mortgagee for endorsement. Once endorsed and returned, forward it to the 2nd mortgagee.
                    </div>
                  )}
                  {myOrder === 2 && !firstReturned && (
                    <div className="text-xs text-amber-500">
                      ⏳ Waiting on 1st mortgagee{firstSibling?.mortgage_company ? ` (${firstSibling.mortgage_company})` : ""} to endorse and return the check before sending here.
                    </div>
                  )}
                  {myOrder === 2 && firstReturned && (
                    <div className="text-xs text-emerald-500">
                      ✅ 1st mortgagee returned the endorsed check — ready to send to this mortgagee.
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-2 pt-2 text-xs">
                    <div>
                      <div className="text-muted-foreground">Check sent to mortgagee</div>
                      <div className="font-medium">
                        {req.check_sent_date ? format(new Date(req.check_sent_date), "MMM d, yyyy") : "—"}
                      </div>
                    </div>
                    <div>
                      <div className="text-muted-foreground">Endorsed check received back</div>
                      <div className="font-medium">
                        {req.check_received_back_date ? format(new Date(req.check_received_back_date), "MMM d, yyyy") : "—"}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2 pt-1">
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      disabled={savingDates || !!req.check_sent_date || (myOrder === 2 && !firstReturned)}
                      onClick={() => updateEndorsementDate("check_sent_date")}
                    >
                      <Send className="h-3 w-3 mr-1" />
                      Mark check sent
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      disabled={savingDates || !req.check_sent_date || !!req.check_received_back_date}
                      onClick={() => updateEndorsementDate("check_received_back_date")}
                    >
                      <CheckCircle2 className="h-3 w-3 mr-1" />
                      Mark received back
                    </Button>
                  </div>
                  {siblings.length > 0 && (
                    <div className="pt-2 space-y-1">
                      {siblings.map((s) => (
                        <div key={s.id} className="text-[11px] flex items-center justify-between gap-2 border-t border-border/40 pt-1">
                          <span className="truncate">
                            <span className="text-muted-foreground">{s.endorsement_order === 1 ? "1st" : s.endorsement_order === 2 ? "2nd" : "•"}:</span>{" "}
                            <span className="font-medium">{s.mortgage_company || "Mortgage"}</span>
                            {s.id === req.id && <span className="ml-1 text-primary">(this request)</span>}
                          </span>
                          <span className="text-muted-foreground">
                            {s.check_received_back_date
                              ? "returned"
                              : s.check_sent_date
                              ? "sent"
                              : s.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            )}


            {/* Contact log (owner, 2026-11-12): the homeowner timeline update and the tenant updates
                side by side, each with its own visibility rule. */}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 [&>*]:min-w-0">
              {/* Log update to homeowner timeline (AWS: SQL 124, the working agent only) */}
              {(mortgageUsesAwsBackend ? canWork && !!req.check_intake_item_id : !!req.claim_id) && (
                <Card>
                  <CardContent className="pt-4 space-y-2">
                    <div className="font-semibold text-sm flex items-center gap-2">
                      <FileText className="h-4 w-4" /> Log update to homeowner timeline
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      Post a note the homeowner (and contractor) will see on their live claim timeline.
                    </p>
                    <div className="flex gap-1.5 flex-wrap">
                      <Button
                        type="button"
                        size="sm"
                        variant={updateKind === "mortgage_followup" ? "default" : "outline"}
                        className="h-7 text-xs"
                        onClick={() => setUpdateKind("mortgage_followup")}
                      >
                        <Phone className="h-3 w-3 mr-1" /> Call to mortgage
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant={updateKind === "mortgage_update" ? "default" : "outline"}
                        className="h-7 text-xs"
                        onClick={() => setUpdateKind("mortgage_update")}
                      >
                        <Send className="h-3 w-3 mr-1" /> General update
                      </Button>
                    </div>
                    <Textarea
                      value={updateNote}
                      onChange={(e) => setUpdateNote(e.target.value)}
                      placeholder={updateKind === "mortgage_followup"
                        ? "e.g. Spoke with Sarah at ServiceMac — TPA received, waiting on inspection."
                        : "e.g. Sent endorsed check + waiver of lien to mortgage overnight."}
                      rows={2}
                      className="text-sm"
                    />
                    <div className="flex justify-end">
                      <Button
                        size="sm"
                        className="h-7 text-xs"
                        disabled={postingUpdate || !updateNote.trim()}
                        onClick={postMortgageUpdate}
                      >
                        {postingUpdate ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Send className="h-3 w-3 mr-1" />}
                        Post to timeline
                      </Button>
                    </div>
                    {/* Contact log (AWS: SQL 163): what is already on the homeowner's timeline for this claim, newest first,
                        so the agent knows contact was made (owner 2026-11-12). */}
                    {mortgageUsesAwsBackend && (
                      <div className="space-y-1.5 border-t pt-2">
                        <div className="text-[11px] font-medium text-muted-foreground">Contact log</div>
                        {homeownerTimeline.length === 0 ? (
                          <p className="text-[11px] text-muted-foreground">No updates logged on the homeowner timeline yet.</p>
                        ) : (
                          <ul className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
                            {homeownerTimeline.map((e) => (
                              <li key={e.event_id} className="rounded bg-muted/40 px-2 py-1.5 text-xs">
                                <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                                  <span className="truncate">{timelineEntryLabel(e)}</span>
                                  <span className="shrink-0">{new Date(e.occurred_at).toLocaleString()}</span>
                                </div>
                                {e.note && <div className="mt-0.5 whitespace-pre-wrap break-words">{e.note}</div>}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </CardContent>
                </Card>
              )}

              {/* Updates / messages with tenant. Gated on the request's check id, not
                  the check row: on AWS the agent cannot read the tenant's check. */}
              {req.check_intake_item_id && (
                <Card>
                  <CardContent className="pt-4 space-y-3">
                    <div className="font-semibold text-sm flex items-center gap-2">
                      <Send className="h-4 w-4" /> Updates to tenant
                    </div>
                    <div className="max-h-64 overflow-auto space-y-2 border border-border rounded p-2 bg-muted/20">
                      {messages.length === 0 ? (
                        <p className="text-xs text-muted-foreground text-center py-4">No messages yet.</p>
                      ) : (
                        messages.map((m) => (
                          <div key={m.id} className={`text-sm rounded p-2 ${m.sender_id === user?.id ? "bg-primary/10 ml-8" : "bg-card mr-8 border border-border"}`}>
                            <div className="whitespace-pre-wrap">{m.body}</div>
                            <div className="text-[10px] text-muted-foreground mt-1">
                              {m.sender_id === user?.id ? "You" : m.from_desk ? "Mortgage Desk" : "Tenant"} · {formatDistanceToNow(new Date(m.created_at), { addSuffix: true })}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                    {/* Same rule as aws_mortgage_desk_working_request: in progress, and the
                        assigned agent or the platform owner. Read-only otherwise. */}
                    {req.status === "in_progress" &&
                      (req.assigned_employee_id === user?.id || isPlatformOwner(user?.email, user?.id)) && (
                      <div className="space-y-2">
                        <Textarea
                          rows={2}
                          placeholder="Send an update to the tenant (also visible in their check thread)…"
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                        />
                        <Button size="sm" disabled={posting || !draft.trim()} onClick={postMessage}>
                          {posting ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <Send className="h-4 w-4 mr-1" />}
                          Send update
                        </Button>
                      </div>
                    )}
                  </CardContent>
                </Card>
              )}
            </div>


            {/* Check details */}
            {check ? (
              <Card>
                <CardContent className="pt-4 space-y-3">
                  <div className="font-semibold text-sm flex items-center gap-2">
                    <DollarSign className="h-4 w-4" /> Check details
                  </div>
                  <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
                    <Field label="Amount" value={check.amount != null ? `$${Number(check.amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "—"} />
                    <Field label="Check #" value={check.check_number || "—"} />
                    <Field label="Carrier" value={displayCase(check.carrier_name) || "—"} />
                    <Field label="Issue date" value={formatIssueDateDisplay(check.issue_date)} />
                    <Field label="Payee" value={displayCase(check.payee_line) || "—"} className="col-span-2" />
                    {check.payee_address && <Field label="Payee address" value={check.payee_address} className="col-span-2" />}
                    {check.property_address && <Field label="Property" value={check.property_address} className="col-span-2" />}
                    {check.detected_claim_number && <Field label="Claim # (from check)" value={check.detected_claim_number} />}
                    {check.funds_type && <Field label="Funds type" value={check.funds_type} />}
                    <Field label="Stage" value={check.check_stage || check.status || "—"} />
                  </div>

                  {(images.front || images.back) && (
                    <div className="grid grid-cols-2 gap-2 pt-2">
                      {/* VOID on every check image on the Desk, no link or download (owner 2026-11-13). */}
                      {images.front && <VoidStampedCheckImage src={images.front} label="Front" onError={() => { failedImages.current.front = true; }} />}
                      {images.back && <VoidStampedCheckImage src={images.back} label="Back" onError={() => { failedImages.current.back = true; }} />}
                    </div>
                  )}
                </CardContent>
              </Card>
            ) : (
              <Card><CardContent className="py-4 text-sm text-muted-foreground">No check linked to this request.</CardContent></Card>
            )}

            {/* Claim / homeowner info — prefer tenant-provided request fields, fall back to claim */}
            {(claim || req.homeowner_name || req.claim_number || req.policy_number) && (
              <Card>
                <CardContent className="pt-4 space-y-3">
                  <div className="font-semibold text-sm flex items-center gap-2">
                    <Home className="h-4 w-4" /> Claim & homeowner
                  </div>
                  <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
                    <Field label="Claim #" value={req.claim_number || claim?.claim_number || "—"} />
                    <Field label="Policy #" value={req.policy_number || claim?.policy_number || "—"} />
                    <Field label="Loss type" value={req.loss_type || claim?.loss_type || "—"} />
                    <Field
                      label="Date of loss"
                      value={formatIssueDateDisplay(req.date_of_loss || claim?.loss_date)}
                    />
                    <Field label="Insurance" value={req.insurance_company || claim?.insurance_company || "—"} className="col-span-2" />
                    <Field label={<><User className="h-3 w-3 inline mr-1" />Homeowner</>} value={displayCase(req.homeowner_name || claim?.policyholder_name) || "—"} className="col-span-2" />
                    {(req.homeowner_email || claim?.policyholder_email) && (
                      <Field label={<><Mail className="h-3 w-3 inline mr-1" />Email</>} value={req.homeowner_email || claim!.policyholder_email!} />
                    )}
                    {(req.homeowner_phone || claim?.policyholder_phone) && (
                      <Field label={<><Phone className="h-3 w-3 inline mr-1" />Phone</>} value={req.homeowner_phone || claim!.policyholder_phone!} />
                    )}
                    {(req.property_address || claim?.policyholder_address) && (
                      <Field label={<><MapPin className="h-3 w-3 inline mr-1" />Address</>} value={req.property_address || claim!.policyholder_address!} className="col-span-2" />
                    )}
                    {req.homeowner_ssn_last_four && (
                      <Field label="SSN (last 4)" value={`•••-••-${req.homeowner_ssn_last_four}`} />
                    )}
                    {claim?.adjuster_name && <Field label="Adjuster" value={`${claim.adjuster_name}${claim.adjuster_phone ? ` · ${claim.adjuster_phone}` : ""}`} className="col-span-2" />}
                    {claim?.loan_number && !req.loan_number && <Field label="Loan # (claim)" value={claim.loan_number} />}
                  </div>
                  {claim?.loss_description && (
                    <div className="text-xs bg-muted/40 rounded p-2 whitespace-pre-wrap">{claim.loss_description}</div>
                  )}
                  {mortgageUsesAwsBackend ? (
                    <div className="pt-1">
                      {/* Send from the Desk session (SQL 163); the server sends to the homeowner on file, fixing
                          missing_cognito_token (owner 2026-11-12). */}
                      <DeskSendHomeownerLinkButton
                        client={deskEsignClient}
                        requestId={req.id}
                        homeownerName={req.homeowner_name || claim?.policyholder_name}
                        homeownerEmail={req.homeowner_email || claim?.policyholder_email}
                      />
                    </div>
                  ) : req.claim_id ? (
                    <div className="pt-1">
                      <SendCheckTrackingLinkButton
                        claimId={req.claim_id}
                        tenantId={req.tenant_id}
                        defaultName={req.homeowner_name || claim?.policyholder_name}
                        defaultEmail={req.homeowner_email || claim?.policyholder_email}
                        defaultPhone={req.homeowner_phone || claim?.policyholder_phone}
                        label="Send tracking link to homeowner"
                        senderOverride="checksops"
                      />
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            )}


            {/* Loss draft monitoring (SQL 166): the tenant sees the change on the check thread */}
            {showMonitoring && lossDraft && (
              <Card>
                <CardContent className="pt-4 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-sm font-semibold">Loss draft monitoring</div>
                    <Badge variant="secondary">{MORTGAGE_DESK_MONITORING_LABEL[currentMonitoring]}</Badge>
                  </div>
                  {mortgageDeskLossDraftClosed(lossDraft) ? (
                    <p className="text-xs text-muted-foreground">The loss draft is closed; its monitoring can no longer change.</p>
                  ) : (
                    <div className="flex gap-2">
                      {(["monitored", "not_monitored"] as const).map((type) => (
                        <Button
                          key={type}
                          size="sm"
                          variant="outline"
                          className={choiceButtonClass(currentMonitoring === type)}
                          aria-pressed={currentMonitoring === type}
                          disabled={currentMonitoring === type || settingMonitoring}
                          onClick={() => setMonitoringTarget(type)}
                        >
                          {currentMonitoring === type && <Check className="h-3.5 w-3.5" />}
                          {MORTGAGE_DESK_MONITORING_LABEL[type]}
                        </Button>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            )}

            {/* Loss draft documents — add/generate/upload/send */}
            {lossDraftId && (
              <Card>
                <CardContent className="pt-4">
                  <LossDraftDocsManager
                    supabaseClient={supabase}
                    lossDraftId={lossDraftId}
                    claimId={req.claim_id}
                    actorId={user?.id ?? null}
                    docs={lossDocs as any}
                    onChanged={() => void load()}
                    canSendSignature={!!(req.homeowner_email && (req.homeowner_name || claim?.policyholder_name))}
                    onSendForSignature={({ docId, path, fileName, documentLabel, signedUrl }) => {
                      setPendingDoc({ path, url: signedUrl, fileName, lossDraftDocId: docId, documentLabel });
                      setPlacedFields([]);
                      setPlacerOpen(true);
                    }}
                    claimContext={{
                      homeowner_name: req.homeowner_name || claim?.policyholder_name,
                      homeowner_email: req.homeowner_email || claim?.policyholder_email,
                      property_address: req.property_address || claim?.policyholder_address || check?.property_address,
                      claim_number: req.claim_number || claim?.claim_number || check?.detected_claim_number,
                      policy_number: req.policy_number || claim?.policy_number,
                      carrier: req.insurance_company || claim?.insurance_company || check?.carrier_name,
                      loss_date: req.date_of_loss || claim?.loss_date,
                      mortgage_company: req.mortgage_company,
                      loan_number: req.loan_number || claim?.loan_number,
                    }}
                  />
                </CardContent>
              </Card>
            )}

            {/* Tenant Management's private notes to the assigned agent (AWS, SQL 158) */}
            {agentNotes.length > 0 && (
              <Card>
                <CardContent className="pt-4 space-y-3">
                  <div className="font-semibold text-sm flex items-center justify-between">
                    <span>Notes from Tenant Management</span>
                    <span className="text-xs text-muted-foreground">{agentNotes.length}</span>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Private to you and Tenant Management. The company on this check does not see them.
                  </p>
                  <ul className="space-y-2">
                    {agentNotes.map((n) => (
                      <li key={n.note_id} className="rounded-md border border-border p-2 text-sm">
                        <div className="whitespace-pre-wrap break-words">{n.body}</div>
                        <div className="text-[11px] text-muted-foreground mt-1">{new Date(n.created_at).toLocaleString()}</div>
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            )}

            {/* Auto-shared library documents of every company on the check (AWS, SQL 156) */}
            {sharedLibrary && sharedLibrary.length > 0 && (
              <Card>
                <CardContent className="pt-4 space-y-3">
                  <div className="font-semibold text-sm flex items-center justify-between">
                    <span className="flex items-center gap-2">
                      <FileText className="h-4 w-4" /> Shared from Document Libraries
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {sharedLibrary.reduce((n, g) => n + g.documents.length, 0)}
                    </span>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Mortgage documents every company on this check shares with the Mortgage Desk. Ready to forward to the lender.
                  </p>
                  {sharedLibrary.map((group) => (
                    <div key={group.tenantId} className="space-y-1">
                      <div className="flex items-center gap-2 text-xs font-medium">
                        <span className="truncate">{group.tenantName}</span>
                        <Badge variant={group.requestingTenant ? "default" : "secondary"} className="text-[10px]">
                          {group.requestingTenant ? "Requesting company" : "Partner"}
                        </Badge>
                      </div>
                      <ul className="text-sm divide-y divide-border">
                        {group.documents.map((d) => (
                          <li key={d.tenant_document_id} className="py-2 flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="truncate font-medium">{d.file_name}</div>
                              {d.doc_type && (
                                <div className="text-[11px] text-muted-foreground truncate">{sharedLibraryDocLabel(d.doc_type)}</div>
                              )}
                            </div>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={`Download ${d.file_name}`}
                              onClick={() => downloadFromBucket(MORTGAGE_DESK_SHARED_LIBRARY_BUCKET, d.file_path, d.file_name)}
                            >
                              <Download className="h-4 w-4" />
                            </Button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </CardContent>
              </Card>
            )}

            {/* Library documents attached when the check was sent (those not already listed above) */}
            {attachedLibraryDocs.length > 0 && (
              <Card>
                <CardContent className="pt-4 space-y-3">
                  <div className="font-semibold text-sm flex items-center justify-between">
                    <span className="flex items-center gap-2">
                      <FileText className="h-4 w-4" /> Shared from tenant Document Library
                    </span>
                    <span className="text-xs text-muted-foreground">{attachedLibraryDocs.length}</span>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Auto-attached when this check was sent to the Mortgage Desk. Ready to forward to the lender.
                  </p>
                  <ul className="text-sm divide-y divide-border">
                    {attachedLibraryDocs.map((d) => (
                      <li key={d.id} className="py-2 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate font-medium">{d.file_name}</div>
                          {d.doc_type && (
                            <div className="text-[11px] text-muted-foreground truncate">
                              {d.doc_type.replace(/^library:/, "")}
                            </div>
                          )}
                        </div>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => downloadFromBucket(d.bucket, d.file_path, d.file_name)}
                        >
                          <Download className="h-4 w-4" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            )}

            {/* Files */}
            <Card>

              <CardContent className="pt-4 space-y-3">
                <div className="font-semibold text-sm flex items-center justify-between">
                  <span className="flex items-center gap-2"><FileText className="h-4 w-4" /> Check file attachments</span>
                  <span className="text-xs text-muted-foreground">{files.length}</span>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Every document the contractor adds to this check file (adjuster worksheet, carrier estimate, etc.)
                  shows here automatically — including files uploaded after the request was sent.
                </p>
                {files.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No attachments yet.</p>
                ) : (
                  <ul className="text-sm divide-y divide-border">
                    {files.map((f) => (
                      <li key={f.id} className="py-2 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate font-medium">{f.file_name}</div>
                          <div className="text-[11px] text-muted-foreground flex flex-wrap gap-x-2">
                            {f.category && <span>{f.category}</span>}
                            {f.category === "mortgage_ops_signature" && <span className="text-amber-600">for homeowner signature</span>}
                            <span>{formatDistanceToNow(new Date(f.created_at), { addSuffix: true })}</span>
                          </div>
                          {f.description && <div className="text-xs text-muted-foreground truncate">{f.description}</div>}
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {mortgageUsesAwsBackend && canWork && isDeskSignableFile(f.file_path) && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs"
                              onClick={() => openDeskSignature({ name: f.file_name, path: f.file_path })}
                              title="Send for signature"
                            >
                              <Send className="h-3 w-3 mr-1" /> Send for signature
                            </Button>
                          )}
                          <Button size="sm" variant="ghost" onClick={() => downloadFile(f.file_path, f.file_name)}>
                            <Download className="h-4 w-4" />
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

              </CardContent>
            </Card>

            {/* Send document for homeowner signature */}
            {req.check_intake_item_id && canWork && (
              <Card className="border-primary/40">
                <CardContent className="pt-4 space-y-3">
                  <div className="font-semibold text-sm flex items-center gap-2">
                    <Send className="h-4 w-4 text-primary" /> Send document to homeowner
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Upload a document (e.g. 3rd-party authorization, mortgagee endorsement).
                    If it needs the homeowner's signature, keep the checkbox on — the tenant will
                    be notified in their check thread to route it to the homeowner
                    {req.homeowner_name ? ` (${req.homeowner_name})` : ""}
                    {req.homeowner_email ? ` at ${req.homeowner_email}` : ""}.
                  </p>
                  <Input
                    placeholder="Document name / purpose (e.g. 3rd-party authorization)"
                    value={uploadDesc}
                    onChange={(e) => setUploadDesc(e.target.value)}
                  />
                  <label className="flex items-center gap-2 text-xs">
                    <input
                      type="checkbox"
                      checked={uploadForSignature}
                      onChange={(e) => setUploadForSignature(e.target.checked)}
                    />
                    {mortgageUsesAwsBackend
                      ? "Send for signature after upload (PDF or DOCX)"
                      : "Requires homeowner signature (tenant will be notified to send)"}
                  </label>
                  <label className="inline-flex">
                    <input
                      type="file"
                      className="hidden"
                      disabled={uploading}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void uploadDoc(f);
                        e.currentTarget.value = "";
                      }}
                    />
                    <Button asChild size="sm" disabled={uploading}>
                      <span>
                        {uploading ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <Upload className="h-4 w-4 mr-1" />}
                        {uploadForSignature ? "Upload & send for signature" : "Upload document"}
                      </span>
                    </Button>
                  </label>
                </CardContent>
              </Card>
            )}

            {/* Signature requests — sent to homeowner via e-sign (AWS: every request on the check, SQL 124) */}
            {(req.claim_id || (mortgageUsesAwsBackend && req.check_intake_item_id)) && (
              <Card>
                <CardContent className="pt-4 space-y-3">
                  <div className="font-semibold text-sm flex items-center gap-2">
                    <FileText className="h-4 w-4" /> Signature requests
                    <span className="text-xs text-muted-foreground font-normal">({sigRequests.length})</span>
                  </div>
                  {sigRequests.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      {mortgageUsesAwsBackend
                        ? "No signature requests yet. Use \"Send for signature\" on a PDF or DOCX check file, or upload one above."
                        : "No signature requests yet. Upload a PDF above with \"Requires homeowner signature\" on to email it to the homeowner for e-signature."}
                    </p>
                  ) : (
                    <ul className="text-sm divide-y divide-border">
                      {sigRequests.map((s) => (
                        <li key={s.id} className="py-2 space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-medium">{s.document_name}</span>
                            <span className="flex items-center gap-1 shrink-0">
                              {mortgageUsesAwsBackend && (s.final_pdf_path || s.document_path) && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="h-6 px-2 text-[11px]"
                                  onClick={() => downloadFile(s.final_pdf_path || s.document_path, s.document_name)}
                                  title={s.final_pdf_path ? "Open signed PDF" : "Open document"}
                                >
                                  <Download className="h-3 w-3 mr-1" />
                                  {s.final_pdf_path ? "Signed PDF" : "Document"}
                                </Button>
                              )}
                              <Badge variant={s.status === "completed" ? "default" : s.status === "declined" || s.status === "failed" ? "destructive" : "secondary"} className="text-[10px]">
                                {mortgageUsesAwsBackend ? deskSignatureStatusLabel(s.status) : s.status.replace("_", " ")}
                              </Badge>
                            </span>
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            Sent {formatDistanceToNow(new Date(s.created_at), { addSuffix: true })}
                          </div>
                          {s.signature_signers?.map((sg) => (
                            <div key={sg.id} className="text-xs flex items-center justify-between gap-2 pl-2">
                              <span className="truncate">
                                {sg.signer_name} <span className="text-muted-foreground">· {sg.signer_email}</span>
                              </span>
                              <span className="text-[11px] text-muted-foreground whitespace-nowrap">
                                {mortgageUsesAwsBackend ? deskSignerStatusLabel(sg) : sg.status === "signed" && sg.signed_at
                                  ? `Signed ${format(new Date(sg.signed_at), "MMM d")}`
                                  : sg.viewed_at
                                  ? `Viewed ${format(new Date(sg.viewed_at), "MMM d")}`
                                  : sg.delivery_status === "sent"
                                  ? "Email sent"
                                  : sg.delivery_status === "failed"
                                  ? "Send failed"
                                  : sg.status}
                              </span>
                            </div>
                          ))}
                        </li>
                      ))}
                    </ul>
                  )}
                </CardContent>
              </Card>
            )}


            {/* Shipping & mail-to — everything here is visible to the tenant */}
            <Card>
              <CardContent className="pt-4 space-y-3">
                <div className="font-semibold text-sm flex items-center gap-2">
                  <MapPin className="h-4 w-4" /> Shipping &amp; mail-to address
                </div>
                <p className="text-[11px] text-muted-foreground">
                  The tenant sees this address and label on their loss draft — so they can
                  ship the check themselves if they'd rather use their own label.
                </p>

                <div>
                  <label className="text-[10px] tracking-wide text-muted-foreground">Mail to (name)</label>
                  <Input
                    value={mailToName}
                    onChange={(e) => setMailToName(e.target.value)}
                    placeholder="Mortgage company / loss draft dept"
                    className="h-8 text-sm"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between">
                    <label className="text-[10px] tracking-wide text-muted-foreground">Mailing address</label>
                    <Button size="sm" variant="ghost" className="h-6 text-[11px]" onClick={prefillMailToFromDirectory}>
                      Pull from directory
                    </Button>
                  </div>
                  <Textarea
                    rows={4}
                    value={mailToAddress}
                    onChange={(e) => setMailToAddress(e.target.value)}
                    placeholder={"Attn: Loss Draft Dept\n1234 Main St\nSuite 100\nCity, ST 00000"}
                    className="text-sm"
                  />
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[10px] tracking-wide text-muted-foreground">Carrier</label>
                    <Input
                      value={shipCarrier}
                      onChange={(e) => setShipCarrier(e.target.value)}
                      placeholder="FedEx / UPS / USPS"
                      className="h-8 text-sm"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] tracking-wide text-muted-foreground">Tracking #</label>
                    <Input
                      value={shipTracking}
                      onChange={(e) => setShipTracking(e.target.value)}
                      placeholder="Tracking number"
                      className="h-8 text-sm"
                    />
                  </div>
                </div>

                {req.shipping_label_path && (
                  <div className="flex items-center justify-between gap-2 rounded border border-border/60 bg-muted/30 p-2 text-xs">
                    <span className="truncate">
                      🏷️ {req.shipping_label_name || "Shipping label"}
                      {req.shipping_label_uploaded_at && (
                        <span className="text-muted-foreground">
                          {" "}· {format(new Date(req.shipping_label_uploaded_at), "MMM d, yyyy")}
                        </span>
                      )}
                    </span>
                    <Button size="sm" variant="outline" className="h-7 text-xs" onClick={openShippingLabel}>
                      <Download className="h-3 w-3 mr-1" /> Open
                    </Button>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <label className="inline-flex">
                    <input
                      type="file"
                      className="hidden"
                      accept="application/pdf,image/*"
                      disabled={uploadingLabel}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void uploadShippingLabel(f);
                        e.target.value = "";
                      }}
                    />
                    <Button size="sm" variant="outline" className="h-8 text-xs" disabled={uploadingLabel} asChild>
                      <span>
                        {uploadingLabel ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Upload className="h-3 w-3 mr-1" />}
                        {req.shipping_label_path ? "Replace label" : "Upload shipping label"}
                      </span>
                    </Button>
                  </label>
                  <Button size="sm" className="h-8 text-xs" disabled={savingShipping} onClick={() => saveShippingDetails()}>
                    {savingShipping ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <CheckCircle2 className="h-3 w-3 mr-1" />}
                    Save shipping details
                  </Button>
                </div>
              </CardContent>
            </Card>


            {/* Tenant usage — mortgage-ops work rolls up into the tenant's
                monthly usage. No per-request contractor invoice is sent; ChecksOps
                sweeps totals at month end. */}
            <Card>
              <CardContent className="pt-4 space-y-3">
                <div className="font-semibold text-sm flex items-center gap-2">
                  <DollarSign className="h-4 w-4" /> Tenant usage (billed monthly)
                </div>
                <p className="text-[11px] text-muted-foreground">
                  $10 services is applied automatically. Record the actual 2-day
                  shipping label cost so it's included in the tenant's end-of-month
                  usage sweep. No invoice is emailed for this request.
                </p>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[10px] tracking-wide text-muted-foreground">Services (fixed)</label>
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-muted-foreground">$</span>
                      <Input
                        type="number"
                        value={invoiceServices}
                        readOnly
                        disabled
                        className="h-8 text-sm bg-muted cursor-not-allowed"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="text-[10px] tracking-wide text-muted-foreground">Shipping label paid</label>
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-muted-foreground">$</span>
                      <Input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="0.00"
                        value={invoiceShipping}
                        onChange={(e) => setInvoiceShipping(e.target.value)}
                        className="h-8 text-sm"
                      />
                    </div>
                  </div>
                </div>

                <div>
                  <label className="text-[10px] tracking-wide text-muted-foreground">Shipping description</label>
                  <Input
                    value={invoiceShippingDesc}
                    onChange={(e) => setInvoiceShippingDesc(e.target.value)}
                    className="h-8 text-sm"
                  />
                </div>

                {/* "Internal notes (optional)" removed (owner, 2026-11-12). Notes already saved on the
                    request are kept: invoiceNotes still loads them and save sends them unchanged. */}

                <div className="flex items-center justify-between pt-1">
                  <div className="text-sm">
                    <span className="text-muted-foreground">Tenant will be billed:</span>{" "}
                    <strong>
                      $
                      {(
                        (parseFloat(invoiceServices || "0") || 0) +
                        (parseFloat(invoiceShipping || "0") || 0)
                      ).toFixed(2)}
                    </strong>
                    {tenant?.name && (
                      <span className="text-[11px] text-muted-foreground ml-2">
                        · {tenant.name}
                      </span>
                    )}
                  </div>
                  <Button size="sm" disabled={invoiceBusy} onClick={saveShippingCost}>
                    {invoiceBusy ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <Send className="h-4 w-4 mr-1" />}
                    Save to tenant usage
                  </Button>
                </div>
              </CardContent>
            </Card>

            <Separator />
            <div className="text-[11px] text-muted-foreground">
              Request ID: {req.id}
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>

    {/* Loss draft monitoring confirm (SQL 166): the escrow warning when escrow or draws are already recorded. */}
    <Dialog open={!!monitoringTarget} onOpenChange={(v) => { if (!v && !settingMonitoring) setMonitoringTarget(null); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{monitoringConfirm?.title}</DialogTitle>
          <DialogDescription>{monitoringConfirm?.description}</DialogDescription>
        </DialogHeader>
        {monitoringConfirm?.warning && (
          <p className="text-sm rounded-md border border-amber-300 bg-amber-50 p-3 text-amber-900">{monitoringConfirm.warning}</p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={settingMonitoring} onClick={() => setMonitoringTarget(null)}>Cancel</Button>
          <Button disabled={settingMonitoring} onClick={() => void confirmSetMonitoring()}>
            {settingMonitoring && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}
            {monitoringTarget ? `Set to ${MORTGAGE_DESK_MONITORING_LABEL[monitoringTarget]}` : "Confirm"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    {/* Desk e-sign (AWS, SQL 124): signers, fields, send from ChecksOps. */}
    {req && (
      <MortgageDeskSignatureDialog
        client={deskEsignClient}
        open={deskSigOpen}
        onOpenChange={(v) => { setDeskSigOpen(v); if (!v) setDeskSigDoc(null); }}
        requestId={req.id}
        document={deskSigDoc}
        defaultSigners={defaultDeskSigners({ homeownerName, homeownerEmail })}
        onSent={() => { void load(); onAction?.(); }}
      />
    )}

    {/* Signature field placer — same UX as Freedom CRM. */}
    <Dialog open={placerOpen} onOpenChange={(v) => { if (!sending) setPlacerOpen(v); }}>
      <DialogContent className="max-w-5xl max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Place signature fields</DialogTitle>
          <DialogDescription>
            Click the document to drop signature, date, or text fields where the homeowner
            should sign. When you're ready, click Send to email the request.
          </DialogDescription>
        </DialogHeader>
        {pendingDoc && (
          <Suspense fallback={<div className="py-10 text-center text-sm text-muted-foreground">Loading document editor…</div>}>
          <FieldPlacementEditor
            documentUrl={pendingDoc.url}
            onFieldsChange={setPlacedFields}
            signerCount={1}
          />
          </Suspense>
        )}
        <DialogFooter className="gap-2">
          <Button
            variant="outline"
            onClick={() => setPlacerOpen(false)}
            disabled={sending}
          >
            Save draft (don't send yet)
          </Button>
          <Button onClick={sendPlacedSignatureRequest} disabled={sending}>
            {sending ? (
              <><Loader2 className="h-4 w-4 animate-spin mr-1" /> Sending…</>
            ) : (
              <><Send className="h-4 w-4 mr-1" /> Send to homeowner ({placedFields.length} field{placedFields.length === 1 ? "" : "s"})</>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  );
}

function Field({ label, value, className }: { label: React.ReactNode; value: React.ReactNode; className?: string }) {
  return (
    <div className={className}>
      <div className="text-[10px] tracking-wide text-muted-foreground">{label}</div>
      <div className="truncate">{value}</div>
    </div>
  );
}

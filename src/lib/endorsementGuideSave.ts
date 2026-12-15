import { supabase } from "@/integrations/supabase/client";
import type { EndorsementOverride } from "@/lib/endorsementLayout";
import { endorsementOverrideAtGuide, type EndorsementPhotoGuideBox } from "@/lib/endorsementPhotoGuide";

/**
 * The endorsement_override to write together with a new back photo, when the person moved the
 * endorsement box on the crop screen. It keeps the check's saved pay-to choice and adds the box.
 * Returns undefined when the box could not be moved (a PDF,
 * or a screen without the movable box), so the caller leaves the saved placement alone.
 */
export async function endorsementOverrideForNewBackPhoto(
  checkId: string,
  placement: { endorsementBox: EndorsementPhotoGuideBox } | undefined,
): Promise<(EndorsementOverride & { box?: EndorsementPhotoGuideBox }) | undefined> {
  if (!placement) return undefined;
  const { data, error } = await supabase
    .from("check_intake_items")
    .select("endorsement_override")
    .eq("id", checkId)
    .maybeSingle();
  if (error) throw error;
  const saved = (data?.endorsement_override ?? null) as Partial<EndorsementOverride> | null;
  return endorsementOverrideAtGuide(saved, placement.endorsementBox);
}

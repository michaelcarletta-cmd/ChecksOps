import { supabase } from "@/integrations/supabase/client";
import { compressCheckImage } from "@/lib/compressCheckImage";

/**
 * Saves the photo as it was before Make darker in the check's Files, and returns where it is stored.
 * Call it before the darkened photo is saved on the check. It throws when either save fails, so a darkened photo
 * never becomes the check image without its original on file.
 */
export async function savePhotoBeforeDarkening({ checkId, side, photo, uploadedBy }: {
  checkId: string;
  side: "front" | "back";
  photo: File;
  uploadedBy: string | null;
}): Promise<string> {
  const original = await compressCheckImage(photo);
  const path = `checks/reupload/${checkId}/${side}-${Date.now()}-before-darkening.jpg`;
  const type = original.type || "image/jpeg";
  const { error: uploadError } = await supabase.storage
    .from("claim-files")
    .upload(path, original, { contentType: type, upsert: false });
  if (uploadError) throw uploadError;
  const { error: fileRowError } = await supabase.from("check_files").insert({
    check_intake_item_id: checkId,
    file_name: `${side === "front" ? "Front" : "Back"} of check (original photo).jpg`,
    file_path: path,
    file_type: type,
    file_size: original.size,
    category: "other",
    source: "manual",
    uploaded_by: uploadedBy,
  });
  if (fileRowError) throw fileRowError;
  return path;
}

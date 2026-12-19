/**
 * saveFile (lib/saveFile.ts) for buttons that do not await: starts the save and shows an error
 * toast if it fails (in the app, a file that could not be written or shared).
 */
import { toast } from "sonner";
import { saveFile } from "./saveFile.ts";

export function saveFileOrToast(body: Uint8Array | Blob | string, filename: string, type: string): void {
  saveFile(body, filename, type).catch((error: unknown) => {
    toast.error(`We couldn't save the file. Try again. (${error instanceof Error ? error.message : String(error)})`);
  });
}

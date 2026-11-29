import { createFamilyComponent } from "@koma/ui/themes/family-skins";
import { UpdaterDownloadProgressClassic } from "./UpdaterDownloadProgressClassic";
import { UpdaterDownloadProgressNoir } from "./noir/UpdaterDownloadProgressNoir";

export const UpdaterDownloadProgress = createFamilyComponent(
  UpdaterDownloadProgressClassic,
  UpdaterDownloadProgressNoir,
);

export default UpdaterDownloadProgress;

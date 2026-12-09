export interface DirectoryPickerOptions {
  id?: string;
  mode?: "read" | "readwrite";
}

export interface WindowWithDirectoryPicker extends Window {
  showDirectoryPicker(options?: DirectoryPickerOptions): Promise<FileSystemDirectoryHandle>;
}

export const hasDirectoryPicker = (value: Window): value is WindowWithDirectoryPicker =>
  "showDirectoryPicker" in value && typeof value.showDirectoryPicker === "function";

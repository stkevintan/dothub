import { useState } from "react";
import { api, type StoredFile } from "../api.js";
import { DiffViewer } from "./DiffViewer.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";

export interface SaveDialogProps {
  space: string;
  file: StoredFile;
  text: string;
  onClose: () => void;
  onSaved: (version: number) => void;
}

export function SaveDialog({ space, file, text, onClose, onSaved }: SaveDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function submit() {
    setBusy(true);
    setError(undefined);
    try {
      const r = await api.save(space, file.path, text, file.version);
      onSaved(r.version);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Save {file.path}</DialogTitle>
          <DialogDescription>
            Changes take effect immediately on save — live subscriptions render directly from D1.
          </DialogDescription>
        </DialogHeader>
        <DiffViewer path={file.path} original={file.content} modified={text} />
        {error && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={busy} onClick={submit}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

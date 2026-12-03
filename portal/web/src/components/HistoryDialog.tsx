import { useEffect, useState } from "react";
import { api, type Version } from "../api.js";
import { DiffViewer } from "./DiffViewer.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";

export interface HistoryDialogProps {
  space: string;
  path: string;
  current: string;
  onClose: () => void;
  onLoad: (content: string, version: number) => void;
}

export function HistoryDialog({ space, path, current, onClose, onLoad }: HistoryDialogProps) {
  const [list, setList] = useState<Version[]>();
  const [picked, setPicked] = useState<{ v: number; content: string }>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    api.history(space, path).then(
      (r) => setList(r.versions),
      (e) => setError((e as Error).message),
    );
  }, [space, path]);

  async function viewVersion(v: number) {
    setError(undefined);
    try {
      const r = await api.version(space, path, v);
      setPicked({ v, content: r.content });
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>History · {path}</DialogTitle>
        </DialogHeader>
        {error && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}
        {picked ? (
          <div className="flex flex-col gap-3">
            <p className="text-xs text-muted-foreground">Comparing v{picked.v} (red) against your current editor text (green).</p>
            <DiffViewer path={path} original={picked.content} modified={current} />
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setPicked(undefined)}>
                Back
              </Button>
              <Button size="sm" onClick={() => onLoad(picked.content, picked.v)}>
                Load v{picked.v} into editor
              </Button>
            </DialogFooter>
          </div>
        ) : !list ? (
          <p className="text-xs text-muted-foreground">Loading…</p>
        ) : list.length === 0 ? (
          <p className="text-xs text-muted-foreground">No saved versions yet.</p>
        ) : (
          <div className="flex flex-col gap-2">
            {list.map((v) => (
              <div key={v.version} className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <strong className="text-xs">v{v.version}</strong>
                    {v.deleted && <Badge variant="destructive">deleted</Badge>}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {new Date(v.updated_at).toLocaleString()} · {v.updated_by}
                  </p>
                </div>
                {!v.deleted && (
                  <Button variant="outline" size="xs" onClick={() => viewVersion(v.version)}>
                    View
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

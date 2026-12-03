import { useEffect, useRef, useState } from "react";

export interface InlineRenameInputProps {
  initial: string;
  busy?: boolean;
  onCommit: (next: string) => void;
  onCancel: () => void;
}

export function InlineRenameInput({ initial, busy = false, onCommit, onCancel }: InlineRenameInputProps) {
  const [val, setVal] = useState(initial);
  const inputRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const slash = initial.lastIndexOf("/");
    const dot = initial.lastIndexOf(".");
    const end = dot > slash + 1 ? dot : initial.length;
    el.setSelectionRange(slash + 1, end);
  }, [initial]);

  const finish = (commit: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    const trimmed = val.trim();
    if (commit && trimmed && trimmed !== initial) {
      onCommit(trimmed);
    } else {
      onCancel();
    }
  };

  return (
    <input
      ref={inputRef}
      value={val}
      disabled={busy}
      aria-label="Rename file"
      className="h-6 w-full rounded border border-ring bg-background px-1.5 text-xs text-foreground outline-none"
      onChange={(e) => setVal(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          finish(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          finish(false);
        }
      }}
      onBlur={() => finish(true)}
    />
  );
}

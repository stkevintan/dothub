import { useEffect, useRef, useState } from "preact/hooks";

/** VS Code-style inline filename input inside a sidebar tree row. */
export function InlineRenameInput({
  initial,
  busy,
  onCommit,
  onCancel,
}: {
  initial: string;
  busy?: boolean;
  onCommit: (next: string) => void;
  onCancel: () => void;
}) {
  const [val, setVal] = useState(initial);
  const inputRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const slash = initial.lastIndexOf("/");
    const dot = initial.lastIndexOf(".");
    const start = slash + 1;
    const end = dot > start ? dot : initial.length;
    el.setSelectionRange(start, end);
  }, []);

  const finish = (commit: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    const trimmed = val.trim().replace(/^\/+/, "");
    if (!commit || !trimmed || trimmed === initial) onCancel();
    else onCommit(trimmed);
  };

  return (
    <input
      ref={inputRef}
      type="text"
      class="tree-rename-input"
      value={val}
      disabled={busy}
      aria-label="Rename file"
      onClick={(e) => e.stopPropagation()}
      onInput={(e) => setVal((e.target as HTMLInputElement).value)}
      onKeyDown={(e) => {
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

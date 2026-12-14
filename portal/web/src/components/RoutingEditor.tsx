import { ArrowRight, ChevronDown, GripVertical, Plus, Trash2, X } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import {
  type AvailableRuleSet,
  type GroupType,
  type RoutingDoc,
  type RoutingGroup,
  type RoutingRule,
  type RuleMatcherKind,
} from "../routing-editor.js";
import { reorderArray, useDragReorder, useInlineDragReorder } from "../lib/use-drag-reorder.js";
import { cn } from "../lib/utils.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Checkbox } from "./ui/checkbox.js";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Input } from "./ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";

const MATCHER_LABELS: Record<RuleMatcherKind, string> = {
  rule_set: "Rule Set",
  domain_suffix: "Domain Suffix",
  domain: "Domain",
  domain_keyword: "Domain Keyword",
  ip_cidr: "IP CIDR",
  ip_is_private: "Private IP",
};

const MATCHER_PLACEHOLDERS: Record<Exclude<RuleMatcherKind, "rule_set" | "ip_is_private">, string> = {
  domain_suffix: "openai.com, claude.ai",
  domain: "example.com",
  domain_keyword: "google, github",
  ip_cidr: "10.0.0.0/8, 192.168.0.0/16",
};

function CommaListInput({
  values,
  placeholder,
  onChange,
}: {
  values: string[];
  placeholder: string;
  onChange: (next: string[]) => void;
}) {
  const serialized = values.join(", ");
  const [text, setText] = useState(serialized);
  const [focused, setFocused] = useState(false);

  // Sync external changes (e.g. Revert or row reorder) when not actively typing.
  const display = focused ? text : serialized;

  return (
    <Input
      value={display}
      onFocus={() => {
        setText(serialized);
        setFocused(true);
      }}
      onBlur={() => {
        setFocused(false);
        const vals = text
          .split(/[,\n]/)
          .map((s) => s.trim())
          .filter(Boolean);
        onChange(vals);
        setText(vals.join(", "));
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        const vals = raw
          .split(/[,\n]/)
          .map((s) => s.trim())
          .filter(Boolean);
        onChange(vals);
      }}
      placeholder={placeholder}
      className="h-8 min-w-[180px] flex-1 font-mono text-xs"
    />
  );
}

function SortableMemberBadges({
  members,
  onReorder,
  onRemove,
}: {
  members: string[];
  onReorder: (fromIdx: number, toIdx: number) => void;
  onRemove: (member: string) => void;
}) {
  const drag = useInlineDragReorder(members.length, onReorder);
  if (members.length === 0) return null;
  const ds = drag.dragState;

  return (
    <div ref={drag.listRef} className="flex flex-wrap items-center gap-1.5">
      {members.map((m, idx) => {
        const isDragging = ds?.fromIdx === idx;
        const isTargetBefore = !!ds && !isDragging && ds.overIdx === idx && ds.fromIdx > idx;
        const isTargetAfter = !!ds && !isDragging && ds.overIdx === idx && ds.fromIdx < idx;
        return (
          <div
            key={m}
            ref={(el) => drag.setItemRef(idx, el)}
            style={drag.getItemStyle(idx)}
            className={cn(
              "relative inline-flex items-center",
              isTargetBefore && "before:absolute before:-left-1 before:top-0.5 before:bottom-0.5 before:w-0.5 before:rounded-full before:bg-primary",
              isTargetAfter && "after:absolute after:-right-1 after:top-0.5 after:bottom-0.5 after:w-0.5 after:rounded-full after:bg-primary",
            )}
          >
            <Badge
              variant="secondary"
              className={cn(
                "gap-1 pr-1 font-mono text-[11px]",
                members.length > 1 && "pl-1",
                isDragging && "shadow-md ring-2 ring-primary/40 select-none",
              )}
            >
              {members.length > 1 && (
                <button
                  type="button"
                  title="Drag to reorder"
                  aria-label={`Drag member ${m} to reorder`}
                  className="flex h-4 w-3.5 shrink-0 cursor-grab items-center justify-center rounded text-muted-foreground/70 hover:text-foreground active:cursor-grabbing touch-none select-none"
                  {...drag.getHandleProps(idx)}
                >
                  <GripVertical className="h-3 w-3" />
                </button>
              )}
              <span>{m}</span>
              <button
                type="button"
                className="rounded hover:bg-muted-foreground/20 cursor-pointer"
                aria-label={`Remove member ${m}`}
                onClick={() => onRemove(m)}
              >
                <X className="h-3 w-3" />
              </button>
            </Badge>
          </div>
        );
      })}
    </div>
  );
}

interface RoutingEditorProps {
  doc: RoutingDoc;
  availableRuleSets: AvailableRuleSet[];
  availableEndpoints?: string[];
  onChange: (next: RoutingDoc) => void;
}

export function RoutingEditor({
  doc,
  availableRuleSets,
  availableEndpoints = [],
  onChange,
}: RoutingEditorProps) {
  const [pickerRuleIdx, setPickerRuleIdx] = useState<number>();
  const [pickerQuery, setPickerQuery] = useState("");
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [groupNameDrafts, setGroupNameDrafts] = useState<Record<number, string>>({});

  const ruleSetByName = useMemo(() => {
    const m = new Map<string, AvailableRuleSet>();
    for (const rs of availableRuleSets) m.set(rs.name, rs);
    return m;
  }, [availableRuleSets]);

  const inlineRuleSetNames = useMemo(
    () => new Set(Object.keys(doc.inlineRuleSets ?? {})),
    [doc.inlineRuleSets],
  );

  const targetOptions = useMemo(() => {
    const names = new Set<string>(["DIRECT", "REJECT"]);
    for (const g of doc.groups) {
      if (g.name.trim()) names.add(g.name.trim());
    }
    for (const ep of availableEndpoints) {
      if (ep.trim()) names.add(ep.trim());
    }
    for (const c of doc.chains ?? []) {
      if (c.name.trim()) names.add(c.name.trim());
    }
    return [...names];
  }, [doc.groups, doc.chains, availableEndpoints]);

  function updateGroup(idx: number, patch: Partial<RoutingGroup>) {
    const groups = doc.groups.map((g, i) => {
      if (i !== idx) return g;
      const next: RoutingGroup = { ...g, ...patch };
      // url-test / fallback groups cannot include DIRECT or REJECT as members.
      if (next.type !== "select" && next.members?.length) {
        const cleaned = next.members.filter((m) => m !== "DIRECT" && m !== "REJECT");
        next.members = cleaned.length ? cleaned : undefined;
      }
      return next;
    });
    onChange({ ...doc, groups });
  }

  function renameGroup(idx: number, rawNewName: string) {
    setGroupNameDrafts((prev) => {
      if (!(idx in prev)) return prev;
      const next = { ...prev };
      delete next[idx];
      return next;
    });
    const oldName = doc.groups[idx]?.name;
    const newName = rawNewName.trim();
    if (!oldName || !newName || newName === oldName) return;
    if (newName === "DIRECT" || newName === "REJECT") return;
    if (doc.groups.some((g, i) => i !== idx && g.name === newName)) return;

    setExpandedGroups((prev) => {
      if (!prev.has(oldName)) return prev;
      const next = new Set(prev);
      next.delete(oldName);
      next.add(newName);
      return next;
    });
    const groups = doc.groups.map((g, i) => {
      const members = g.members?.map((m) => (m === oldName ? newName : m));
      if (i === idx) {
        return { ...g, name: newName, ...(members ? { members } : {}) };
      }
      return members ? { ...g, members } : g;
    });
    const rules = doc.rules.map((r) => (r.target === oldName ? { ...r, target: newName } : r));
    const final = doc.final === oldName ? newName : doc.final;
    const default_proxy = doc.default_proxy === oldName ? newName : doc.default_proxy;
    onChange({ ...doc, groups, rules, final, default_proxy });
  }

  const reorderGroup = useCallback(
    (fromIdx: number, toIdx: number) => {
      if (fromIdx === toIdx) return;
      setGroupNameDrafts({});
      onChange({ ...doc, groups: reorderArray(doc.groups, fromIdx, toIdx) });
    },
    [doc, onChange],
  );

  const groupDrag = useDragReorder(doc.groups.length, reorderGroup);

  function removeGroup(idx: number) {
    if (doc.groups.length <= 1) return;
    setGroupNameDrafts({});
    const removedName = doc.groups[idx]?.name;
    if (removedName) {
      setExpandedGroups((prev) => {
        if (!prev.has(removedName)) return prev;
        const next = new Set(prev);
        next.delete(removedName);
        return next;
      });
    }
    const remaining = doc.groups.filter((_, i) => i !== idx);
    const fallbackTarget = remaining[0]?.name || "DIRECT";
    const groups = remaining.map((g) => {
      if (!removedName || !g.members?.includes(removedName)) return g;
      const cleaned = g.members.filter((m) => m !== removedName);
      return { ...g, members: cleaned.length ? cleaned : undefined };
    });
    const rules = removedName
      ? doc.rules.map((r) => (r.target === removedName ? { ...r, target: fallbackTarget } : r))
      : doc.rules;
    const final = removedName && doc.final === removedName ? fallbackTarget : doc.final;
    const default_proxy = removedName && doc.default_proxy === removedName ? undefined : doc.default_proxy;
    onChange({ ...doc, groups, rules, final, default_proxy });
  }

  function addGroup() {
    let n = doc.groups.length + 1;
    const existing = new Set(doc.groups.map((g) => g.name));
    while (existing.has(`Group ${n}`)) n++;
    onChange({
      ...doc,
      groups: [...doc.groups, { name: `Group ${n}`, type: "select", include: ".*" }],
    });
  }

  function updateRule(idx: number, patch: Partial<RoutingRule>) {
    const rules = doc.rules.map((r, i) => (i === idx ? { ...r, ...patch } : r));
    onChange({ ...doc, rules });
  }

  const reorderRule = useCallback(
    (fromIdx: number, toIdx: number) => {
      if (fromIdx === toIdx) return;
      onChange({ ...doc, rules: reorderArray(doc.rules, fromIdx, toIdx) });
    },
    [doc, onChange],
  );

  const ruleDrag = useDragReorder(doc.rules.length, reorderRule);

  function removeRule(idx: number) {
    onChange({ ...doc, rules: doc.rules.filter((_, i) => i !== idx) });
  }

  function addRule(matcher: RuleMatcherKind) {
    const defaultTarget = matcher === "ip_is_private" ? "DIRECT" : doc.groups[0]?.name || "DIRECT";
    onChange({
      ...doc,
      rules: [{ matcher, values: [], target: defaultTarget }, ...doc.rules],
    });
    if (matcher === "rule_set") {
      setPickerQuery("");
      setPickerRuleIdx(0);
    }
  }

  function toggleRuleSetInRule(ruleIdx: number, rsName: string) {
    const r = doc.rules[ruleIdx];
    if (!r || r.matcher !== "rule_set") return;
    const has = r.values.includes(rsName);
    const values = has ? r.values.filter((x) => x !== rsName) : [...r.values, rsName];
    updateRule(ruleIdx, { values });
  }

  const pickerRule = pickerRuleIdx !== undefined ? doc.rules[pickerRuleIdx] : undefined;
  const filteredRuleSets = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    if (!q) return availableRuleSets;
    return availableRuleSets.filter((rs) => rs.name.toLowerCase().includes(q) || rs.kind.includes(q));
  }, [availableRuleSets, pickerQuery]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-4">
        {/* Proxy Groups */}
        <section className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <div>
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Proxy Groups ({doc.groups.length})
              </h4>
              <p className="text-xs text-muted-foreground">
                Outbound groups shown in your client. Drag the grip handle to reorder; nodes match via Include / Exclude regex.
              </p>
            </div>
            <Button type="button" variant="outline" size="xs" onClick={addGroup}>
              <Plus className="h-3 w-3" />
              Add Group
            </Button>
          </div>

          <div ref={groupDrag.listRef} className="flex flex-col gap-2">
            {doc.groups.map((g, idx) => {
              const memberChoices = targetOptions.filter(
                (t) =>
                  t !== g.name &&
                  !(g.members ?? []).includes(t) &&
                  (g.type === "select" || (t !== "DIRECT" && t !== "REJECT")),
              );
              const showAdvanced = expandedGroups.has(g.name) || !!g.exclude || !!g.url || (g.providers?.length ?? 0) > 0;
              const isDraggingGroup = groupDrag.dragState?.fromIdx === idx;
              return (
                <div
                  key={idx}
                  ref={(el) => groupDrag.setItemRef(idx, el)}
                  style={groupDrag.getItemStyle(idx)}
                  className={cn(
                    "rounded-lg border bg-card p-3",
                    isDraggingGroup && "border-primary/60 bg-card/95 shadow-lg ring-2 ring-primary/30 select-none",
                  )}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={doc.groups.length <= 1}
                      title="Drag to reorder"
                      aria-label={`Drag group ${g.name || `#${idx + 1}`} to reorder`}
                      className={cn(
                        "-ml-1 flex h-8 w-6 shrink-0 items-center justify-center rounded text-muted-foreground touch-none select-none",
                        doc.groups.length > 1
                          ? "cursor-grab hover:bg-muted hover:text-foreground active:cursor-grabbing"
                          : "cursor-default opacity-30",
                      )}
                      {...groupDrag.getHandleProps(idx)}
                    >
                      <GripVertical className="h-4 w-4" />
                    </button>
                    <Input
                      value={groupNameDrafts[idx] ?? g.name}
                      onChange={(e) => setGroupNameDrafts((prev) => ({ ...prev, [idx]: e.target.value }))}
                      onBlur={() => {
                        if (idx in groupNameDrafts) renameGroup(idx, groupNameDrafts[idx]!);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.currentTarget.blur();
                        } else if (e.key === "Escape") {
                          setGroupNameDrafts((prev) => {
                            if (!(idx in prev)) return prev;
                            const next = { ...prev };
                            delete next[idx];
                            return next;
                          });
                          e.currentTarget.blur();
                        }
                      }}
                      placeholder="Group name"
                      className="h-8 w-36 font-medium sm:w-44"
                    />
                    <Select
                      value={g.type}
                      onValueChange={(v) => updateGroup(idx, { type: v as GroupType })}
                    >
                      <SelectTrigger className="h-8 w-28 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="select">select</SelectItem>
                        <SelectItem value="url-test">url-test</SelectItem>
                        <SelectItem value="fallback">fallback</SelectItem>
                      </SelectContent>
                    </Select>
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <Input
                        value={g.include ?? ""}
                        onChange={(e) => updateGroup(idx, { include: e.target.value || undefined })}
                        placeholder="Include nodes regex (e.g. .* or HK|JP)"
                        className="h-8 min-w-[140px] flex-1 font-mono text-xs"
                      />
                      {g.include !== ".*" && (
                        <Button
                          variant="ghost"
                          size="xs"
                          className="shrink-0 text-[11px]"
                          title="Match all nodes (.*)"
                          onClick={() => updateGroup(idx, { include: ".*" })}
                        >
                          All (.*)
                        </Button>
                      )}
                    </div>
                    <div className="flex items-center gap-0.5">
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        disabled={doc.groups.length <= 1}
                        className="text-destructive hover:text-destructive"
                        title="Delete group"
                        aria-label="Delete group"
                        onClick={() => removeGroup(idx)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>

                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-medium text-muted-foreground">Members:</span>
                    <SortableMemberBadges
                      members={g.members ?? []}
                      onReorder={(fromIdx, toIdx) => {
                        const next = reorderArray(g.members ?? [], fromIdx, toIdx);
                        updateGroup(idx, { members: next.length ? next : undefined });
                      }}
                      onRemove={(m) => {
                        const next = (g.members ?? []).filter((x) => x !== m);
                        updateGroup(idx, { members: next.length ? next : undefined });
                      }}
                    />
                    {memberChoices.length > 0 && (
                      <Select
                        value=""
                        onValueChange={(v) => {
                          if (!v) return;
                          updateGroup(idx, { members: [...(g.members ?? []), v] });
                        }}
                      >
                        <SelectTrigger className="h-6 w-auto gap-1 px-2 text-[11px] text-muted-foreground">
                          <Plus className="h-3 w-3" />
                          <span>Add member</span>
                        </SelectTrigger>
                        <SelectContent>
                          {memberChoices.map((c) => (
                            <SelectItem key={c} value={c}>
                              {c}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}

                    {(g.type === "url-test" || g.type === "fallback") && (
                      <div className="ml-auto flex items-center gap-1.5">
                        <span className="text-[11px] text-muted-foreground">Interval (s):</span>
                        <Input
                          type="number"
                          min={30}
                          value={g.interval ?? ""}
                          onChange={(e) => {
                            const n = Number(e.target.value);
                            updateGroup(idx, { interval: e.target.value && Number.isFinite(n) && n > 0 ? n : undefined });
                          }}
                          placeholder="300"
                          className="h-6 w-20 font-mono text-xs"
                        />
                      </div>
                    )}

                    <button
                      type="button"
                      className={cn(
                        "inline-flex items-center gap-0.5 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer",
                        !(g.type === "url-test" || g.type === "fallback") && "ml-auto",
                      )}
                      onClick={() =>
                        setExpandedGroups((prev) => {
                          const next = new Set(prev);
                          if (showAdvanced) next.delete(g.name);
                          else next.add(g.name);
                          return next;
                        })
                      }
                    >
                      <ChevronDown className={cn("h-3 w-3 transition-transform", showAdvanced && "rotate-180")} />
                      {showAdvanced ? "Less" : "More"}
                    </button>
                  </div>

                  {showAdvanced && (
                    <div className="mt-2.5 grid grid-cols-1 gap-2 border-t pt-2.5 sm:grid-cols-2">
                      <div className="flex flex-col gap-1">
                        <label className="text-[11px] text-muted-foreground">Exclude nodes regex</label>
                        <Input
                          value={g.exclude ?? ""}
                          onChange={(e) => updateGroup(idx, { exclude: e.target.value || undefined })}
                          placeholder="e.g. test|expired"
                          className="h-7 font-mono text-xs"
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label className="text-[11px] text-muted-foreground">Health check URL (optional)</label>
                        <Input
                          value={g.url ?? ""}
                          onChange={(e) => updateGroup(idx, { url: e.target.value || undefined })}
                          placeholder="https://www.gstatic.com/generate_204"
                          className="h-7 font-mono text-xs"
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {/* Routing Rules */}
        <section className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Routing Rules ({doc.rules.length})
              </h4>
              <p className="text-xs text-muted-foreground">
                Matched top to bottom. New rules are added at the top; drag the grip handle to reorder.
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <Button type="button" variant="outline" size="xs" onClick={() => addRule("rule_set")}>
                <Plus className="h-3 w-3" />
                Add Rule Set
              </Button>
              <Button type="button" variant="ghost" size="xs" onClick={() => addRule("domain_suffix")}>
                <Plus className="h-3 w-3" />
                Add Domain / IP
              </Button>
            </div>
          </div>

          {doc.inlineRuleSets && Object.keys(doc.inlineRuleSets).length > 0 && (
            <div className="rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-1.5 text-[11px] text-muted-foreground">
              This routing config also has {Object.keys(doc.inlineRuleSets).length} legacy inline <code className="font-mono">rule_sets</code> definition(s); they are preserved automatically when saving.
            </div>
          )}

          <div ref={ruleDrag.listRef} className="flex flex-col gap-2">
            {doc.rules.map((r, idx) => {
              const ds = ruleDrag.dragState;
              const isDragging = ds?.fromIdx === idx;
              const displayIdx = !ds
                ? idx
                : isDragging
                  ? ds.overIdx
                  : ds.fromIdx < ds.overIdx && idx > ds.fromIdx && idx <= ds.overIdx
                    ? idx - 1
                    : ds.fromIdx > ds.overIdx && idx >= ds.overIdx && idx < ds.fromIdx
                      ? idx + 1
                      : idx;
              return (
              <div
                key={idx}
                ref={(el) => ruleDrag.setItemRef(idx, el)}
                style={ruleDrag.getItemStyle(idx)}
                className={cn(
                  "flex flex-wrap items-center gap-2 rounded-lg border bg-card px-3 py-2",
                  isDragging && "border-primary/60 bg-card/95 shadow-lg ring-2 ring-primary/30 select-none",
                )}
              >
                <button
                  type="button"
                  disabled={doc.rules.length <= 1}
                  title="Drag to reorder"
                  aria-label={`Drag rule #${idx + 1} to reorder`}
                  className={cn(
                    "-ml-1 flex h-8 w-6 shrink-0 items-center justify-center rounded text-muted-foreground touch-none select-none",
                    doc.rules.length > 1
                      ? "cursor-grab hover:bg-muted hover:text-foreground active:cursor-grabbing"
                      : "cursor-default opacity-30",
                  )}
                  {...ruleDrag.getHandleProps(idx)}
                >
                  <GripVertical className="h-4 w-4" />
                </button>
                <span className="w-6 shrink-0 font-mono text-[11px] text-muted-foreground">#{displayIdx + 1}</span>
                <Select
                  value={r.matcher}
                  onValueChange={(v) => updateRule(idx, { matcher: v as RuleMatcherKind, values: [] })}
                >
                  <SelectTrigger className="h-8 w-32 shrink-0 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(MATCHER_LABELS) as RuleMatcherKind[]).map((k) => (
                      <SelectItem key={k} value={k}>
                        {MATCHER_LABELS[k]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                {r.matcher === "rule_set" ? (
                  <div className="flex min-w-[180px] flex-1 flex-wrap items-center gap-1.5">
                    {r.values.map((name) => {
                      const rs = ruleSetByName.get(name);
                      const isInline = inlineRuleSetNames.has(name);
                      const isMissing = !rs && !isInline;
                      return (
                        <Badge
                          key={name}
                          variant={isMissing ? "destructive" : rs?.kind === "local" ? "success" : "info"}
                          className="gap-1 pr-1 font-mono text-[11px]"
                          title={isMissing ? `Rule set "${name}" not found in rule-sets/` : rs?.path ?? "inline rule_set"}
                        >
                          {rs ? (rs.kind === "local" ? "L" : "R") : isInline ? "I" : "!"} · {name}
                          <button
                            type="button"
                            className="rounded hover:bg-black/15 cursor-pointer"
                            aria-label={`Remove ${name}`}
                            onClick={() => toggleRuleSetInRule(idx, name)}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </Badge>
                      );
                    })}
                    <Button
                      variant="outline"
                      size="xs"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => {
                        setPickerQuery("");
                        setPickerRuleIdx(idx);
                      }}
                    >
                      <Plus className="h-3 w-3" />
                      Pick rule set
                    </Button>
                  </div>
                ) : r.matcher === "ip_is_private" ? (
                  <div className="flex min-w-[180px] flex-1 items-center gap-1.5 text-xs text-muted-foreground">
                    <Badge variant="secondary" className="font-mono text-[11px]">
                      ip_is_private: true
                    </Badge>
                    <span>LAN / loopback / RFC 1918</span>
                  </div>
                ) : (
                  <CommaListInput
                    values={r.values}
                    placeholder={MATCHER_PLACEHOLDERS[r.matcher]}
                    onChange={(vals) => updateRule(idx, { values: vals })}
                  />
                )}

                <div className="flex items-center gap-1.5">
                  <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <Select
                    value={r.target}
                    onValueChange={(v) => updateRule(idx, { target: v })}
                  >
                    <SelectTrigger className="h-8 w-28 text-xs font-medium">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {targetOptions.map((t) => (
                        <SelectItem key={t} value={t}>
                          {t}
                        </SelectItem>
                      ))}
                      {r.target && !targetOptions.includes(r.target) && (
                        <SelectItem value={r.target}>{r.target}</SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex items-center gap-0.5">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="text-destructive hover:text-destructive"
                    title="Delete rule"
                    aria-label="Delete rule"
                    onClick={() => removeRule(idx)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
              );
            })}

            {doc.rules.length === 0 && (
              <p className="rounded-lg border border-dashed py-6 text-center text-xs text-muted-foreground">
                No routing rules yet. All traffic will go to the Final fallback target below.
              </p>
            )}
          </div>
        </section>

        {/* Final Fallback */}
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3">
          <div>
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Final Fallback</h4>
            <p className="text-xs text-muted-foreground">
              Default target for traffic that does not match any rule above.
            </p>
          </div>
          <Select value={doc.final} onValueChange={(v) => onChange({ ...doc, final: v })}>
            <SelectTrigger className="h-8 w-40 font-medium">
              <SelectValue placeholder="Choose target" />
            </SelectTrigger>
            <SelectContent>
              {targetOptions.map((t) => (
                <SelectItem key={t} value={t}>
                  {t}
                </SelectItem>
              ))}
              {doc.final && !targetOptions.includes(doc.final) && (
                <SelectItem value={doc.final}>{doc.final}</SelectItem>
              )}
            </SelectContent>
          </Select>
        </section>

        {/* Default Proxy Group */}
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3">
          <div>
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Default Proxy Group</h4>
            <p className="text-xs text-muted-foreground">
              Proxy group used for sing-box remote DNS detour, Global mode, and remote rule-set downloads.
            </p>
          </div>
          <Select
            value={doc.default_proxy || "__auto__"}
            onValueChange={(v) => onChange({ ...doc, default_proxy: v === "__auto__" ? undefined : v })}
          >
            <SelectTrigger className="h-8 w-40 font-medium">
              <SelectValue placeholder="Auto" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__auto__">Auto</SelectItem>
              {doc.groups
                .map((g) => g.name)
                .filter(Boolean)
                .map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              {doc.default_proxy && !doc.groups.some((g) => g.name === doc.default_proxy) && (
                <SelectItem value={doc.default_proxy}>{doc.default_proxy}</SelectItem>
              )}
            </SelectContent>
          </Select>
        </section>
      </div>

      {/* Rule Set Picker Dialog */}
      <Dialog open={pickerRuleIdx !== undefined} onOpenChange={(open) => !open && setPickerRuleIdx(undefined)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Pick Rule Sets</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <Input
              value={pickerQuery}
              onChange={(e) => setPickerQuery(e.target.value)}
              placeholder="Search rule sets (e.g. loyalsoldier, geosite, ads)…"
              autoFocus
            />
            <div className="flex max-h-[50dvh] flex-col gap-1 overflow-auto rounded-md border p-2">
              {filteredRuleSets.map((rs) => {
                const checked = pickerRule?.values.includes(rs.name) ?? false;
                return (
                  <label
                    key={rs.name}
                    className="flex items-center justify-between gap-2 rounded px-2 py-1.5 text-xs hover:bg-muted/60 cursor-pointer"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Checkbox
                        checked={checked}
                        onCheckedChange={() => pickerRuleIdx !== undefined && toggleRuleSetInRule(pickerRuleIdx, rs.name)}
                      />
                      <span className="truncate font-mono">{rs.name}</span>
                    </span>
                    <Badge variant={rs.kind === "local" ? "success" : "info"} className="shrink-0 text-[10px]">
                      {rs.kind}
                    </Badge>
                  </label>
                );
              })}
              {filteredRuleSets.length === 0 && (
                <p className="py-4 text-center text-xs text-muted-foreground">
                  No matching rule sets found in <code className="font-mono">rule-sets/</code>.
                </p>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button size="sm" onClick={() => setPickerRuleIdx(undefined)}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

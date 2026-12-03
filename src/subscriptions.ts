/**
 * Subscriptions (design section 14): a rule set plus a selection of nodes. Stored in D1 as
 * subscriptions/<name>.yaml; the token lives in the bot vault as item sub-<name>.
 */
import { parse } from "yaml";
import { z } from "zod";

export const SUB_NAME = /^(?!\.\.?$)[^\x00-\x1f/\\<>:"|?*]{1,64}$/;
export const RULES_NAME = /^(?!\.\.?(?:\/|$))[^\x00-\x1f/\\<>:"|?*]{1,64}(\/(?!\.\.?(?:\/|$))[^\x00-\x1f/\\<>:"|?*]{1,64}){0,5}$/;

export const subscriptionSchema = z
  .object({
    rules: z.string().regex(RULES_NAME).default("default"),
    nodes: z
      .object({
        names: z.array(z.string().min(1)).optional(),
        tags: z.array(z.string().min(1)).optional(),
        include: z.string().optional(),
        exclude: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type Subscription = z.infer<typeof subscriptionSchema>;
export type Selection = Subscription["nodes"];

export function parseSubscription(text: string): Subscription {
  const r = subscriptionSchema.safeParse(parse(text) ?? {});
  if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  return r.data;
}

export const subPath = (name: string) => `subscriptions/${name}.yaml`;
export const rulesPath = (name: string) => `rules/${name}.yaml`;
export const tokenItem = (name: string) => `sub-${name}`;

/**
 * The nodes a selection keeps, in their original order. No selection = all. `names`, `tags`
 * and `include` add up; `exclude` removes. Unknown names are reported, not fatal.
 */
export function selectNodes<T extends { name: string; tags?: string[] }>(all: T[], sel: Selection): { nodes: T[]; unknown: string[] } {
  if (!sel || (!sel.names?.length && !sel.tags?.length && !sel.include && !sel.exclude)) return { nodes: all, unknown: [] };
  const regex = (src: string, what: string) => {
    try {
      return new RegExp(src);
    } catch (e) {
      throw new Error(`nodes.${what}: invalid regex: ${(e as Error).message}`);
    }
  };
  const inc = sel.include ? regex(sel.include, "include") : undefined;
  const exc = sel.exclude ? regex(sel.exclude, "exclude") : undefined;
  const names = new Set(sel.names ?? []);
  const tags = new Set(sel.tags ?? []);
  // Only exclude given: start from everything.
  const base = !names.size && !tags.size && !inc;
  const hasTag = (n: T) => !!tags.size && (n.tags ?? []).some((t) => tags.has(t));
  const nodes = all.filter((n) => (base || names.has(n.name) || hasTag(n) || inc?.test(n.name)) && !exc?.test(n.name));
  const known = new Set(all.map((n) => n.name));
  return { nodes, unknown: [...names].filter((n) => !known.has(n)) };
}

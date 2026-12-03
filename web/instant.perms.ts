import type { InstantRules } from "@instantdb/react";

const rules = {
  documents: {
    allow: { view: "auth.id != null" },
  },
  edits: {
    allow: { view: "auth.id != null" },
  },
  accessGrants: {
    allow: { view: "auth.id != null" },
  },
  identities: {
    allow: { view: "auth.id != null" },
  },
} satisfies InstantRules;

export const permissions = rules;
export default rules;

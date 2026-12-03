import type { InstantRules } from "@instantdb/react";

const rules = {
  documents: {
    allow: { view: "auth != null" },
  },
  edits: {
    allow: { view: "auth != null" },
  },
  accessGrants: {
    allow: { view: "auth != null" },
  },
  identities: {
    allow: { view: "auth != null" },
  },
} satisfies InstantRules;

export const permissions = rules;
export default rules;

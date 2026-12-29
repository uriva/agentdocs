import type { InstantRules } from "@instantdb/react";

const rules = {
  $default: {
    allow: {
      $default: "false",
    },
  },
  attrs: {
    allow: {
      $default: "false",
    },
  },
  $users: {
    allow: {
      view: "auth.id == data.id",
      create: "true",
      update: "false",
      delete: "false",
    },
  },
  documents: {
    allow: {
      view:
        "auth.id != null && (auth.id in data.ref('creator.owner.id') || auth.id in data.ref('accessGrants.grantee.owner.id'))",
    },
  },
  edits: {
    allow: {
      view:
        "auth.id != null && (auth.id in data.ref('document.creator.owner.id') || auth.id in data.ref('document.accessGrants.grantee.owner.id'))",
    },
  },
  accessGrants: {
    allow: {
      view:
        "auth.id != null && (auth.id in data.ref('grantee.owner.id') || auth.id in data.ref('grantor.owner.id') || auth.id in data.ref('document.creator.owner.id'))",
    },
  },
  identities: {
    allow: {
      view:
        "auth.id != null && (auth.id in data.ref('owner.id') || auth.id in data.ref('grantsGiven.grantee.owner.id') || auth.id in data.ref('createdDocuments.accessGrants.grantee.owner.id') || auth.id in data.ref('edits.document.accessGrants.grantee.owner.id'))",
    },
  },
} satisfies InstantRules;

export const permissions = rules;
export default rules;

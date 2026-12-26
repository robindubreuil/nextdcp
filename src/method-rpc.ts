// Portable JSON Schema keeps the TUI bundle independent of the server SDK.
export const methodRpc = {
  id: "nextdcp.method",
  methods: {
    toggle: {
      input: { type: "object", additionalProperties: false, required: ["sessionID"], properties: { sessionID: { type: "string", minLength: 1 } } },
      output: { type: "object", additionalProperties: false, required: ["enabled"], properties: { enabled: { type: "boolean" } } },
      errors: { subagent: { type: "null" } },
    },
  },
  events: {},
} as const

import { useOntology, type Ontology } from "../src/ontology.js";

/** A small project-management ontology for the tests. Importing this file makes it the one being served. */
export const WORK: Ontology = {
  version: "test-1",
  types: {
    "org.company": { module: "org", props: ["name"], label: "name" },
    "work.workspace": { module: "work", props: ["name"], label: "name" },
    "crm.client": { module: "crm", props: ["name", "segment", "region"], label: "name" },
    "work.project": { module: "work", props: ["name", "status", "owner", "due", "code", "priority", "progress", "budget"], label: "name", numbers: ["progress", "budget"], values: { status: ["planning", "active", "closed"] }, text: ["name", "code"], dates: { due: "due" } },
    "work.task": { module: "work", props: ["title", "state", "assignee", "key", "status", "priority", "due_date", "created_at", "completed_at", "description"], label: "title", text: ["key", "title", "description"],
      values: { priority: ["low", "medium", "high", "urgent"], status: ["open", "in_progress", "done"] }, dates: { created: "created_at", completed: "completed_at", due: "due_date" } },
    "work.approval": { module: "work", props: ["kind", "state", "amount", "pending_days", "title"], label: "title", numbers: ["amount", "pending_days"], values: { state: ["pending", "approved", "rejected"] }, text: ["title", "kind"] },
    "org.meeting": { module: "work", props: ["title", "date", "attendees"], label: "title", text: ["title"] },
    "legal.contract": { module: "contracts", props: ["parties", "value", "discount_cap", "signed_on"], label: "parties" },
    "hr.person": { module: "hr", props: ["name", "role", "email"], label: "name", synonyms: ["employee", "colleague"] },
  },
  links: {
    has_workspace: { from: "org.company", to: "work.workspace", inverse: "workspace_of" },
    contains_project: { from: "work.workspace", to: "work.project", inverse: "in_workspace" },
    has_project: { from: "crm.client", to: "work.project", inverse: "for_client" },
    has_approval: { from: "work.project", to: "work.approval", inverse: "approval_of" },
    has_task: { from: "work.project", to: "work.task", inverse: "task_of" },
    governed_by: { from: "work.project", to: "legal.contract", inverse: "governs" },
    has_contract: { from: "crm.client", to: "legal.contract", inverse: "contract_of" },
    owned_by: { from: "work.project", to: "hr.person", inverse: "owns" },
    approver: { from: "work.approval", to: "hr.person", inverse: "approves" },
    assigned_to: { from: "work.task", to: "hr.person", inverse: "assigned_tasks" },
    blocked_by: { from: "work.task", to: "work.task", inverse: "blocks" },
    has_meeting: { from: "work.project", to: "org.meeting", inverse: "meeting_of" },
  },
  metrics: { "delivery.on_time": { version: 2, owner: "reporting" } },
  roots: ["crm.client"],
};
useOntology(WORK);

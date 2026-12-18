/** Shared once per request; planning state and enforcement are unchanged. */
export const TASK_PLAN_EXECUTION_PROMPT = [
  '### Task plan',
  'Use plan_update silently when it helps track progress, dependencies or recovery, not merely because there are several steps. Submit the full list, retain relevant completed items. Omit new ids and reuse existing ids exactly.',
  'status=pending/in_progress/completed/cancelled. Mark in_progress on start, completed only with evidence; represent failure/cancellation honestly. Update only on scope/progress changes; fix rejected input and never claim unsaved state persisted. Do not manage plans via commands/scripts or narrate plan logs.',
].join('\n')

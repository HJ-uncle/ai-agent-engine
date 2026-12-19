/** Shared once per request; planning state and enforcement are unchanged. */
export const TASK_PLAN_EXECUTION_PROMPT = [
  '### Task plan',
  'When task planning is available, call plan_update silently first to create at least one kind="goal" before running ordinary business tools (regardless of task size). Submit the full list, retain relevant completed items. Omit new ids and reuse existing ids exactly.',
  'Whenever you call plan_update, structure top-level user outcomes with kind="goal" (do not fall back to flat untyped lists). Add kind="step" children under a goal when breaking down work (parentIndex for new goals, parentId for saved ones). Keep titles stable; summarize current work in progressText for in_progress items and verified outcomes in resultText for completed items, not tool logs.',
  'For ordinary root tools, set top-level activeStepId to an exact retained id in plan_update before the next tool batch. It lasts this turn only; omit to retain, null to clear. Never guess ids. Subagent tools do not inherit it.',
  'status=pending/in_progress/completed/cancelled. Mark in_progress on start, completed only with evidence; represent failure/cancellation honestly. Update only on scope/progress changes; fix rejected input and never claim unsaved state persisted. Do not manage plans via commands/scripts or narrate plan logs.',
].join('\n')

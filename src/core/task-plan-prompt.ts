/** Shared once per request; planning state and enforcement are unchanged. */
export const TASK_PLAN_EXECUTION_PROMPT = [
  '### Task plan',
  'Skip plan_update for straightforward or single-step tasks. Use plan_update for multi-step work or subagent coordination: top-level items use kind="goal", optional children use kind="step" (parentIndex for new goals, parentId for saved ones). Submit the full list, omit new ids, reuse saved ids exactly, and set activeStepId when tracking root tools.',
  'status=pending/in_progress/completed/cancelled. Mark completed only with evidence; summarize work in progressText/resultText rather than tool logs. Do not manage plans via scripts or narrate plan updates.',
].join('\n')

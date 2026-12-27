/**
 * `slackWebhook` never did anything: nothing read it, so no alarm reached
 * Slack through it. It stays in MonoriseCoreArgs so an app that sets it still
 * compiles, and `warning` is for the deploy to print.
 */
export function checkSlackWebhook(
  id: string,
  slackWebhook: string | undefined,
): { warning?: string } {
  if (slackWebhook === undefined) return {};
  return {
    warning: `[monorise] ${id}: slackWebhook does nothing, and never did: no alarm reaches Slack through it. Remove it, and subscribe to alarmTopic instead, e.g. core.alarmTopic.subscribe('AlarmToSlack', 'src/alarm-to-slack.handler').`,
  };
}

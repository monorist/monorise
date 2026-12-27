import { describe, expect, it } from 'vitest';
import { checkSlackWebhook } from '../slack-webhook';

describe('checkSlackWebhook', () => {
  it('warns that slackWebhook does nothing, naming the component and alarmTopic', () => {
    const { warning } = checkSlackWebhook(
      'core',
      'https://hooks.slack.com/services/x',
    );

    expect(warning).toContain('[monorise] core');
    expect(warning).toContain('slackWebhook does nothing');
    expect(warning).toContain('alarmTopic');
  });

  it('warns for an empty string too, since it was set', () => {
    expect(checkSlackWebhook('core', '').warning).toBeDefined();
  });

  it('says nothing when slackWebhook is left out', () => {
    expect(checkSlackWebhook('core', undefined)).toEqual({});
  });
});

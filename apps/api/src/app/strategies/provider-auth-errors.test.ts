import { describe, expect, test } from 'bun:test';
import { detectProviderAuthFailure, detectProviderFailure } from '@shared/provider-auth-errors';

describe('provider failure classifier', () => {
  test('classifies structured provider quota errors without retaining prompt or key text', () => {
    const failure = detectProviderFailure(
      'ERROR service=llm error={"name":"AI_APICallError","statusCode":429,"responseBody":{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded for prompt-body-that-must-not-leak sk-test-secret"}}} stream error',
    );

    expect(failure).toMatchObject({
      kind: 'quota',
      statusCode: 429,
      providerStatus: 'RESOURCE_EXHAUSTED',
      reason: 'RESOURCE_EXHAUSTED',
    });
    expect(JSON.stringify(failure)).not.toContain('prompt-body-that-must-not-leak');
    expect(JSON.stringify(failure)).not.toContain('sk-test-secret');
  });

  test('takes the HTTP status from the provider error after the OpenCode listening line', () => {
    const startup = 'opencode server listening on http://127.0.0.1:4096';
    expect(detectProviderFailure(startup)).toBeNull();
    expect(detectProviderFailure(`${startup}\nERROR service=llm provider request failed: HTTP 503`))
      .toMatchObject({ kind: 'provider_error', statusCode: 503, reason: 'HTTP 503' });
  });

  test.each([
    'exit code 127',
    'exit code: 127',
    'error={"statusCode":127}',
    'error={"status":"127"}',
    'error={"statusCode":400.5}',
    'statusCode=600',
  ])('does not report a non-HTTP failure status from %s', (output) => {
    expect(detectProviderFailure(`provider request failed: ${output}`)).toMatchObject({
      kind: 'provider_error', reason: 'provider request failed', statusCode: undefined,
    });
  });

  test('finds a real HTTP failure status after a CLI exit code', () => {
    expect(detectProviderFailure('provider request failed: exit code 127; HTTP/1.1 503 Service Unavailable'))
      .toMatchObject({ kind: 'provider_error', reason: 'HTTP 503', statusCode: 503 });
  });

  test.each([
    ['OpenAI error: code=insufficient_quota', 'insufficient_quota'],
    ['OpenAI error: You exceeded your current quota, please check your plan and billing details.', 'quota exhausted'],
  ])('classifies OpenAI quota output without an HTTP status (%s)', (output, reason) => {
    expect(detectProviderFailure(output)).toMatchObject({ kind: 'quota', reason });
  });

  test('classifies Gemini model-not-found output', () => {
    const failure = detectProviderFailure('ModelNotFoundError: Requested entity was not found.');
    expect(failure?.kind).toBe('model_not_found');
  });

  test('preserves auth failure detection for missing credentials wording', () => {
    const authError = detectProviderAuthFailure('OpenCode', 'provider credentials are missing in the runtime container');
    expect(authError?.message).toContain('Authentication failed for OpenCode');
    expect(authError?.message).toContain('credentials are missing');
  });

  test('classifies Gemini terminal quota output before generic auth wording', () => {
    const output = [
      'TerminalQuotaError: You have exhausted your daily quota on this model.',
      'code: 429',
      'If using an API key, credentials are required for requests.',
    ].join('\n');

    const failure = detectProviderFailure(output);
    expect(failure).toMatchObject({
      kind: 'quota',
      statusCode: 429,
    });
    expect(detectProviderAuthFailure('Gemini', output)).toBeNull();
  });

  test('classifies Gemini capacity exhaustion as quota', () => {
    const failure = detectProviderFailure(
      'TerminalQuotaError: You have exhausted your capacity on this model. Your quota will reset after 12h.'
    );

    expect(failure?.kind).toBe('quota');
  });
});

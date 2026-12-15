import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { grokAcpCliFixture, grokCompletedBashFailure } from './fixtures/grok-acp-fixtures.mjs';
import { createGrokAcpAnalysis } from '../scripts/grok-acp-analysis.mjs';
const event = (update, sessionId = 's', meta = {}) => ({ params: { sessionId, update, _meta: meta } });
const call = (id, extra = {}) => ({ sessionUpdate: 'tool_call', toolCallId: id, title: 'read_file', rawInput: { path: '/neutral/file.md' }, ...extra });
function analyze(events) { const a = createGrokAcpAnalysis(); events.forEach((e, i) => a.collect(e, i + 1)); return a.result(); }

test('ACP unique IDs, update-only calls, statuses and snapshot mirrors', () => {
  const output = 'neutral café output';
  const rows = [event(call('a')), event({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: output } }], rawOutput: { FileContent: { content: output, content_concise: output, raw_output: output } } }), event(call('a')), event(call('a'), 'another'), event({ sessionUpdate: 'tool_call_update', toolCallId: 'missing', status: 'failed', rawOutput: { stdout: [...Buffer.from('héllo')], stderr: [] }, content: [{ text: 'summary' }] })];
  const r = analyze(rows);
  assert.equal(r.tools.unique, 3); assert.equal(r.tools.declared, 2); assert.equal(r.tools.updateOnly, 1); assert.equal(r.tools.failed, 1);
  assert.equal(r.tools.outputBytes, Buffer.byteLength(output + 'héllo'));
  assert.equal(r.tools.byTarget[0].calls, 2);
  assert.ok(!JSON.stringify(r).includes(output));
});

test('repeated terminal updates count once and images are excluded', () => {
  const update = { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed', content: [{ text: 'abc' }, { type: 'image', data: 'secret-image' }] };
  const r = analyze([event(call('a')), event(update, 's', { eventId: 'x' }), event(update, 's', { eventId: 'x' }), event(update, 's', { eventId: 'y' })]);
  assert.equal(r.duplicateEvents, 1); assert.equal(r.tools.outputBytes, 3);
  assert.ok(!JSON.stringify(r).includes('secret-image'));
});

test('top-level per-turn usage excludes nested totals and deduplicates turns', () => {
  const usage = { inputTokens: 100, outputTokens: 10, totalTokens: 110, cachedReadTokens: 80, cacheCreationTokens: 0, reasoningTokens: 3, modelCalls: 2, modelUsage: { model: { inputTokens: 100 } } };
  const turn = { sessionUpdate: 'turn_completed', prompt_id: 'p', usage };
  const r = analyze([event(turn), event(turn), event({ sessionUpdate: 'turn_completed', prompt_id: 'other' }), event({ sessionUpdate: 'agent_message_chunk' }, 's', { totalTokens: 9000 })]);
  assert.equal(r.usage.totals.inputTokens, 100); assert.equal(r.usage.totals.modelCalls, 2);
  assert.equal(r.usage.turns, 2); assert.equal(r.usage.turnsWithUsage, 1); assert.equal(r.usage.complete, false);
});

test('compaction and balance diagnoses use explicit lifecycle events only', () => {
  const r = analyze([event({ sessionUpdate: 'auto_compact_started', tokens_used: 200000 }), event({ sessionUpdate: 'auto_compact_completed', tokens_before: 200000, tokens_after: 15000 }), event(call('a', { rawInput: { command: 'echo 402 balance exhausted' } })), event({ sessionUpdate: 'retry_state', message: 'API error (status 402 Payment Required): Grok Build usage balance exhausted' }), event({ sessionUpdate: 'turn_completed', prompt_id: 'p', agent_result: 'API error (status 402 Payment Required): Grok Build usage balance exhausted' })]);
  assert.equal(r.compactions.count, 1); assert.deepEqual(r.diagnoses, ['usage_balance_exhausted']);
  assert.equal(r.compactions.examples[0].after, 15000);
});

test('maintained analyzer CLI discovers ACP and emits bounded safe JSON', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-analyzer-'));
  try {
    const file = path.join(dir, 'fixture.jsonl');
    fs.writeFileSync(file, grokAcpCliFixture.map(JSON.stringify).join('\n'));
    const stdout = execFileSync(process.execPath, ['scripts/analyze-log.mjs', file, '--workflow-waste'], { encoding: 'utf8' });
    const r = JSON.parse(stdout); assert.equal(r.format, 'grok-acp'); assert.equal(r.tools.unique, 1); assert.ok(!stdout.includes('DO_NOT_EMIT_PRIVATE_BODY'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('known structured output variants include editor diffs and task results once', () => {
  const rows = [
    { Content: { content: 'directory listing' } },
    { Result: { output: 'background result', command: 'not-output' } },
    { EditsApplied: { tool_output_for_prompt: 'edit acknowledgement' } },
  ].map((rawOutput, i) => event({ sessionUpdate: 'tool_call_update', toolCallId: String(i), rawOutput }));
  rows.push(event({ sessionUpdate: 'tool_call_update', toolCallId: 'diff', content: [{ type: 'diff', oldText: 'old', newText: 'new' }], rawOutput: { EditsApplied: { new_string: 'new', tool_output_for_prompt: 'duplicate acknowledgement' } } }));
  const r = analyze(rows);
  assert.equal(r.tools.outputBytes, Buffer.byteLength('directory listingbackground resultedit acknowledgementold\nnew'));
  assert.equal(r.tools.unmeasuredOutputCalls, 0);
});

test('completed Bash CLI failures are separate from transport failures and mirrors count once', () => {
  const r = analyze([event(call('bash-failure', { title: 'terminal' })), event(grokCompletedBashFailure), event(grokCompletedBashFailure)]);
  assert.equal(r.tools.failed, 0);
  assert.equal(r.tools.failures.unique, 1);
  assert.equal(r.tools.failures.shell, 1);
  assert.equal(r.tools.failures.transport, 0);
  assert.equal(r.tools.outputBytes, Buffer.byteLength(grokCompletedBashFailure.rawOutput.output_for_prompt));
  assert.deepEqual(r.tools.failures.examples, [{ line: 3, tool: 'terminal', status: 'completed', kinds: ['shell'], exitCode: 1, httpStatus: null }]);
  assert.ok(!JSON.stringify(r).includes('neutral CLI failure'));
});

test('failure breakdown uses explicit envelope metadata, allows overlap and ignores quoted errors', () => {
  const outputs = [
    { status: 'failed', rawOutput: { isError: true, response: { status: 503 }, output: 'private error details' } },
    { status: 'completed', rawOutput: { type: 'Bash', output_for_prompt: 'exit: 2\nneutral', output: [] } },
    { status: 'completed', rawOutput: { type: 'Bash', exit_code: 0, output_for_prompt: 'exit: 0\nexit: 1\nHTTP 500\n{"error":"example","status_code":503}' } },
    { status: 'completed', rawOutput: { FileContent: { content: 'exit: 1\nHTTP 500\n{"isError":true}' } } },
    { status: 'completed', rawOutput: { Result: { statusCode: 404, output: 'private body' } } },
  ];
  const r = analyze(outputs.map((extra, i) => event({ sessionUpdate: 'tool_call_update', toolCallId: String(i), ...extra })));
  assert.equal(r.tools.failed, 1);
  assert.deepEqual({ ...r.tools.failures, examples: undefined }, { unique: 3, transport: 1, shell: 1, http: 2, tool: 1, examples: undefined });
  assert.ok(!JSON.stringify(r).includes('private'));
});

test('failure metadata follows the latest output snapshot and bounded examples', () => {
  const rows = [event(grokCompletedBashFailure), event({ ...grokCompletedBashFailure, rawOutput: { type: 'Bash', exit_code: 0, output_for_prompt: 'exit: 0\nrecovered' } })];
  assert.equal(analyze(rows).tools.failures.unique, 0);
  for (let i = 0; i < 25; i++) rows.push(event({ ...grokCompletedBashFailure, toolCallId: String(i) }));
  const r = analyze(rows);
  assert.equal(r.tools.failures.unique, 25);
  assert.equal(r.tools.failures.examples.length, 20);
});

test('content-only updates retain known raw failure metadata until an explicit raw success', () => {
  const a = createGrokAcpAnalysis();
  a.collect(event(grokCompletedBashFailure), 1);
  a.collect(event({ sessionUpdate: 'tool_call_update', toolCallId: 'bash-failure', status: 'completed', content: [{ text: 'refreshed display' }] }), 2);
  const retained = a.result();
  assert.equal(retained.tools.failures.shell, 1);
  assert.equal(retained.tools.failures.examples[0].line, 1);
  assert.equal(retained.tools.failures.examples[0].exitCode, 1);
  assert.equal(retained.tools.outputBytes, Buffer.byteLength('refreshed display'));
  a.collect(event({ ...grokCompletedBashFailure, rawOutput: { type: 'Bash', exit_code: 0, output_for_prompt: 'exit: 0\nrecovered' } }), 3);
  assert.equal(a.result().tools.failures.shell, 0);
  assert.equal(a.result().tools.failures.unique, 0);
});

test('failed CLI nested HTTP errors retain shell evidence and count once without exposing error bodies', () => {
  const error = { code: 'comic_geometry_recovery_unconfirmed', message: 'PRIVATE_FAILURE_BODY', requestPath: '/private/request.json', cause: { code: 'comic_api_rejected', httpStatus: 403, errorCode: 'generation_studio_key_scope_forbidden' } };
  const output = `exit: 1\nidempotency-key=PRIVATE_KEY\n${JSON.stringify(error)}`;
  const update = { sessionUpdate: 'tool_call_update', toolCallId: 'recover', status: 'completed', rawOutput: { type: 'Bash', exit_code: 1, output_for_prompt: output, output: [...Buffer.from(output)] } };
  const r = analyze([event(call('recover', { title: 'terminal' })), event(update), event(update)]);
  assert.equal(r.tools.unique, 1); assert.equal(r.tools.failures.unique, 1);
  assert.equal(r.tools.failures.shell, 1); assert.equal(r.tools.failures.http, 1); assert.equal(r.tools.failures.transport, 0);
  assert.equal(r.tools.failures.examples[0].httpStatus, 403); assert.deepEqual(r.tools.failures.examples[0].kinds, ['shell', 'http']);
  assert.equal(r.tools.outputBytes, Buffer.byteLength(output));
  assert.ok(!JSON.stringify(r).includes('PRIVATE_')); assert.ok(!JSON.stringify(r).includes('request.json'));
});

test('nested statuses support explicit envelopes and failed stderr but ignore successful stdout and documents', () => {
  const error = JSON.stringify({ code: 'http_request_failed', message: 'private response', cause: { details: { response: { status: 503 } } } });
  const outputs = [
    { Result: { error: { cause: { http_status: 404 } } } },
    { exitCode: 1, stderr: error },
    { exit_code: 1, stderr: 'unrelated warning', stdout: [...Buffer.from(error)] },
    { type: 'Bash', exit_code: 0, output_for_prompt: `exit: 0\n${error}` },
    { FileContent: { content: error } },
    { type: 'Bash', exit_code: 1, output_for_prompt: `exit: 1\n${JSON.stringify({ message: 'not a CLI error envelope', cause: { httpStatus: 500 } })}` },
  ];
  const r = analyze(outputs.map((rawOutput, i) => event({ sessionUpdate: 'tool_call_update', toolCallId: String(i), status: 'completed', rawOutput })));
  assert.equal(r.tools.failures.http, 3); assert.equal(r.tools.failures.shell, 3); assert.equal(r.tools.failures.unique, 4);
  assert.deepEqual(r.tools.failures.examples.map(e => e.httpStatus), [404, 503, 503, null]);
  assert.ok(!JSON.stringify(r).includes('private response'));
});

test('native no-match grep is expected while errors and timeouts retain failure evidence', () => {
  const noMatch = { type: 'GrepSearch', exit_code: 1, match_count: 0, stdout: [...Buffer.from('<workspace_result>No matches</workspace_result>')], stderr: [], file_matches: [] };
  const outputs = [noMatch, { ...noMatch, stderr: [...Buffer.from('unreadable file')] }, { ...noMatch, timed_out: true }];
  const r = analyze(outputs.map((rawOutput, i) => event({ sessionUpdate: 'tool_call_update', toolCallId: String(i), status: 'completed', rawOutput })));
  assert.equal(r.tools.noMatchCalls, 1); assert.equal(r.tools.failures.unique, 2); assert.equal(r.tools.failures.shell, 2);
  assert.equal(r.tools.failures.http, 0); assert.equal(r.tools.failures.transport, 0);
});

test('failed CLI JSON scanning is bounded by output bytes and record count', () => {
  const error = JSON.stringify({ code: 'request_failed', message: 'too far', cause: { httpStatus: 403 } });
  const outputs = ['x'.repeat(256 * 1024) + error, Array(101).fill('preamble').join('\n') + '\n' + error];
  const r = analyze(outputs.map((output_for_prompt, i) => event({ sessionUpdate: 'tool_call_update', toolCallId: String(i), status: 'completed', rawOutput: { type: 'Bash', exit_code: 1, output_for_prompt } })));
  assert.equal(r.tools.failures.shell, 2); assert.equal(r.tools.failures.http, 0);
});

test('native Grok folder and chat history use sibling updates for tool metrics', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'grok-analysis-'));
  try {
    const chat=path.join(dir,'chat_history.jsonl');
    fs.writeFileSync(chat,'{"type":"assistant"}\n');
    fs.writeFileSync(path.join(dir,'updates.jsonl'),JSON.stringify(event(call('sample')))+'\n');
    for (const input of [dir,chat]) {
      const result=execFileSync(process.execPath,['scripts/analyze-log.mjs',input,'--workflow-waste'],{encoding:'utf8'});
      assert.equal(JSON.parse(result).tools.unique,1);
    }
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

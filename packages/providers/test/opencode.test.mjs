import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { opencodeAdapter, opencodeInputIsReady } from '../dist/opencode.js';
import { manifestProblems, selectEntry, unknownEntry } from '../dist/manifest.js';
import { storedArgv } from '../dist/adapter.js';
import { opencodeStreamEvent } from '../dist/opencode-transcript.js';
const m = JSON.parse(readFileSync(new URL('../manifest/opencode-macos-2.6.json', import.meta.url)));
const req = { session_id: '12345678-1234-4234-8234-1234567890ab', runtime_epoch: 1, cwd: '/work/project', runtime_dir: '/support/runtime', binary: '/opt/opencode', runtime_version: '2.6.6', context: { path: '/support/runtime/kairos-context.md', text: 'SCOPED_CONTEXT' }, start_args: ['--prompt', '-hello'] };
test('manifest is valid and gates only reviewed 2.6.6/macOS', async () => {
  assert.deepEqual(manifestProblems(m), []);
  for (const v of ['2.6.5', '2.6.7', '3.0.0', null]) assert.equal(selectEntry([m], 'opencode', v, 'macos'), null);
  assert.equal(selectEntry([m], 'opencode', '2.6.6', 'linux'), null);
  const probe = await opencodeAdapter.probe({ binary: req.binary, os: 'macos', run: async () => ({ code: 0, stdout: 'opencode v2.6.6\n', stderr: '', timedOut: false }) });
  assert.equal(probe.matched, true);
  assert.equal(opencodeAdapter.launchSpec(req, unknownEntry('opencode', '2.6.7', 'macos')).refused, true);
});
test('fresh and exact resume specs preserve context and never replay first prompt', () => {
  const fresh = opencodeAdapter.launchSpec(req, m), argv = storedArgv(fresh);
  assert.deepEqual(argv, ['/opt/opencode', '--standalone', '--session', 'ses_123456781234423482341234567890ab', '--prompt=-hello']);
  assert.equal(fresh.files[0].contents, 'SCOPED_CONTEXT');
  assert.equal(fresh.env.OPENCODE_DISABLE_AUTOUPDATE.literal, 'true');
  assert.deepEqual(JSON.parse(fresh.env.OPENCODE_CLI_CONFIG_CONTENT.literal), {highlights:false});
  assert.deepEqual(JSON.parse(fresh.env.OPENCODE_CONFIG_CONTENT.literal).instructions, ['/support/runtime/opencode-context.md']);
  const resumed = opencodeAdapter.resumeSpec({ ...req, provider_session_id: 'ses_123456781234423482341234567890ab', context: { ...req.context, text: 'CURRENT' } }, m);
  assert.equal(storedArgv(resumed).some(a => a.includes('hello')), false);
  assert.equal(resumed.files[0].contents, 'CURRENT');
  assert.equal(opencodeAdapter.resumeSpec({ ...req, provider_session_id: '../escape' }, m).code, 'E_RESUME_NOT_AVAILABLE');
});
test('permission modes stay explicit and unsupported modes refuse', () => {
  const ask = JSON.parse(opencodeAdapter.launchSpec(req, m).env.OPENCODE_CONFIG_CONTENT.literal);
  assert.deepEqual(ask.permissions, [{ action: '*', resource: '*', effect: 'ask' }]);
  const plan = JSON.parse(opencodeAdapter.launchSpec({ ...req, permissions: 'plan' }, m).env.OPENCODE_CONFIG_CONTENT.literal);
  assert.equal(plan.default_agent, 'plan');
  assert.equal(plan.permissions.find(p => p.action === 'shell').effect, 'deny');
  assert.ok(storedArgv(opencodeAdapter.launchSpec({ ...req, permissions: 'auto' }, m)).includes('--auto'));
  for (const permissions of ['acceptEdits', 'bypass']) assert.equal(opencodeAdapter.launchSpec({ ...req, permissions }, m).code, 'E_LAUNCH_UNSUPPORTED');
});
test('model selection uses root configuration; unknown flags, subcommands and invalid identities refuse', () => {
  const spec = opencodeAdapter.launchSpec({ ...req, argv: ['--model', 'openrouter/openrouter/free'] }, m);
  assert.equal(JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT.literal).model, 'openrouter/openrouter/free');
  for (const argv of [['run'], ['--server=http://elsewhere'], ['--agent', 'build'], ['--auto'], ['--session', 'ses_other'], ['--model', 'x/y#high'], ['--model'], ['--help']]) assert.equal(opencodeAdapter.launchSpec({ ...req, argv }, m).refused, true);
  for (const patch of [{ binary: 'relative' }, { runtime_version: '2.6.7' }, { runtime_dir: req.cwd + '/context' }, { session_id: 'bad' }, { runtime_epoch: 0 }, { start_args: ['--prompt', 'x\0y'] }]) assert.equal(opencodeAdapter.launchSpec({ ...req, ...patch }, m).refused, true);
});
test('JSON events keep unknown usage unknown and never leak error response content', () => {
  assert.deepEqual(opencodeStreamEvent({ type: 'step_finish', part: { tokens: { input: 100, cache: { read: 20 } } } }), { usage: { input: 100, cache_read: 20 } });
  assert.deepEqual(opencodeStreamEvent({ type: 'error', error: { type: 'provider.free-limit', message: 'PRIVATE', response: 'PRIVATE' } }), { error: 'provider.free-limit' });
  assert.equal(opencodeStreamEvent('broken'), null);
  assert.deepEqual(opencodeStreamEvent({ type:'error', error:{ type:'PRIVATE CONTENT' } }),{ error:'provider.error' });
  assert.deepEqual(opencodeStreamEvent({ type: 'step_finish', part: { tokens: { input: -1, output: NaN }, cost: Infinity } }), { usage: {} });
});
test('launch binding probes in scratch HOME and forwards only path locations, never key values', async () => {
  const { opencodeBinding } = await import('../../../services/kairosd/dist/launch/opencode.js');
  const { existsSync } = await import('node:fs');
  let scratch;
  const adapter = { ...opencodeAdapter, async probe(ctx) {
    const result = await ctx.run([process.execPath, '-e', 'process.stdout.write(JSON.stringify({home:process.env.HOME,config:process.env.XDG_CONFIG_HOME,key:!!process.env.OPENROUTER_API_KEY}))'], { timeoutMs: 5000 });
    const env = JSON.parse(result.stdout);scratch=env.home;
    assert.notEqual(scratch, '/synthetic-home');assert.equal(env.config, scratch+'/config');assert.equal(env.key,false);
    return { entry:m,version:'2.6.6',matched:true,notice:null };
  } };
  const result = await opencodeBinding({ adapter, env: { HOME:'/synthetic-home',PATH:'/usr/bin:/bin',OPENROUTER_API_KEY:'SYNTHETIC_NEVER_FORWARD' }, resolveBinary:()=>process.execPath }).prepare({session_id:req.session_id,runtime_epoch:1,cwd:req.cwd,options:{}});
  assert.equal(existsSync(scratch),false);assert.equal(JSON.stringify(result).includes('SYNTHETIC_NEVER_FORWARD'),false);
  assert.equal(result.provider_home,'/synthetic-home/.local/share/opencode');assert.ok(result.env.PATH.literal.includes('/synthetic-home/.opencode/bin'));
});
test('opencodeInputIsReady accepts only empty bordered prompt and rejects dialogs or drafts', () => {
  assert.equal(opencodeInputIsReady(['hello', '┃', '┃', '╹▀▀▀▀▀▀▀▀▀▀▀▀', 'Build · model']), true);
  assert.equal(opencodeInputIsReady(['hello', '┃ draft text', '╹▀▀▀▀▀▀▀▀▀▀▀▀', 'Build · model']), false);
  assert.equal(opencodeInputIsReady(['Free limit reached', '┃', '╹▀▀▀▀▀▀▀▀▀▀▀▀', 'Build · model']), false);
  assert.equal(opencodeInputIsReady(['Permission required', '┃', '╹▀▀▀▀▀▀▀▀▀▀▀▀', 'Build · model']), false);
  assert.equal(opencodeInputIsReady(['Thinking...', '┃', '╹▀▀▀▀▀▀▀▀▀▀▀▀', 'Build · model']), false);
  assert.equal(opencodeInputIsReady(["What's new", '┃', '╹▀▀▀▀▀▀▀▀▀▀▀▀']), false);
});

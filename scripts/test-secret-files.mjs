import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

// Inspect paths only. Do not print secrets or read local environment files in CI.
const git = (args, input) => execFileSync('git', args, { encoding: 'utf8', input }).split('\0').filter(Boolean);
const examples = ['.env.example', 'tradovate-proxy/.dev.vars.example', 'coach-voice/.dev.vars.example'];
const privateFiles = ['.env', '.env.local', '.env.production', 'supabase/functions/.env.test',
    '.dev.vars', 'tradovate-proxy/.dev.vars', 'coach-voice/.dev.vars.preview'];

test('local environment overrides are ignored and example files can be tracked', () => {
    const ignored = git(['check-ignore', '--no-index', '-z', '--stdin'], [...privateFiles, ...examples, ''].join('\0'));
    assert.deepEqual(ignored.sort(), [...privateFiles].sort());
});

test('the index contains no private environment files even if force-added', () => {
    const unsafe = git(['ls-files', '-z']).filter(path =>
        /(^|\/)\.(env|dev\.vars)(\.|$)/.test(path) && !/\.(env|dev\.vars)\.example$/.test(path));
    assert.deepEqual(unsafe, []);
});

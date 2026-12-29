import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import {
  isBlockedAgentEnvKey, normalizeCreateInput,
  startupUnsafePlaceholderContext, substituteStartup,
} from './agent';

/**
 * Security round5 agent copy: startup placeholder unsafe contexts,
 * blocked env parity with the panel list, install entrypoint shape.
 * Keep in sync with server/sec-eggs-round5.test.ts.
 */

const baseEgg = {
  schema: 'mica-egg/1', id: 'test', startup: 'run {{SERVER_NAME}}',
  dockerImages: { main: 'alpine:3.19' },
  variables: [{ envVariable: 'SERVER_NAME', defaultValue: 'smp', rules: 'nullable|string' }],
  installScript: 'echo install',
  installContainer: 'alpine:3.19',
  installEntrypoint: 'ash',
};
const base = {
  name: 'srv-test', egg: baseEgg, env: {},
  resources: { cpu: 100, ramMb: 1024, diskMb: 1024 }, ports: [],
};

describe('startup placeholder unsafe contexts (agent copy)', () => {
  test('heredoc delimiter forms, arithmetic, param expansion, backticks', () => {
    expect(startupUnsafePlaceholderContext('cat <<\\EOF\n{{V}}\nEOF')).toBe('heredoc');
    expect(startupUnsafePlaceholderContext('cat <<$EOF\n{{V}}\nEOF')).toBe('heredoc');
    expect(startupUnsafePlaceholderContext('echo $(({{V}}+1))')).toBe('arithmetic');
    expect(startupUnsafePlaceholderContext('echo ${X:-{{V}}}')).toBe('parameter-expansion');
    expect(startupUnsafePlaceholderContext('echo `echo {{V}}`')).toBe('backtick');
    expect(() => substituteStartup('echo $(({{V}}+1))', { V: '1+2' })).toThrow(/arithmetic/);
    expect(substituteStartup('run {{V}}', { V: 'a b' })).toBe("run 'a b'");
  });
});

describe('blocked env parity', () => {
  test('loader/interpreter keys blocked', () => {
    for (const key of [
      'JAVA_TOOL_OPTIONS', 'PYTHONSTARTUP', 'PYTHONHOME', 'GLIBC_TUNABLES',
      'OPENSSL_CONF', 'CLASSPATH', 'GIT_CONFIG_COUNT', 'PATH',
      'MICAHOST_UPDATE_PUBLIC_KEY',
    ]) {
      expect(isBlockedAgentEnvKey(key), key).toBe(true);
    }
    expect(() => normalizeCreateInput({
      ...base, env: { JAVA_TOOL_OPTIONS: '-javaagent:/tmp/x.jar' },
    })).toThrow(/not allowed/);
  });
});

describe('install entrypoint shape', () => {
  test('traversal/absolute entrypoints refused, basename allowed', () => {
    for (const entrypoint of ['../../bin/sh', '/tmp/evil', 'bin/sh', './ash']) {
      expect(() => normalizeCreateInput({
        ...base, egg: { ...baseEgg, installEntrypoint: entrypoint },
      }), entrypoint).toThrow(/installEntrypoint/);
    }
    for (const entrypoint of ['ash', 'bash', '/bin/sh', '/usr/bin/bash']) {
      expect(() => normalizeCreateInput({
        ...base, egg: { ...baseEgg, installEntrypoint: entrypoint },
      }), entrypoint).not.toThrow();
    }
  });
});
